import { useRef, useState, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';

/** 주문·체결 사용방법 도움말 탭 식별자. */
export type OrdersHelpTabId = 'workflow' | 'status-fill' | 'ledger-safety' | 'faq';

/** 4탭 WAI-ARIA 주문·체결 도움말 탭 목록. */
export const ORDERS_HELP_TABS: { id: OrdersHelpTabId; label: string }[] = [
  { id: 'workflow', label: '처음부터 따라하기' },
  { id: 'status-fill', label: '상태·수량·체결 사전' },
  { id: 'ledger-safety', label: '원장 대조·안전장치 사전' },
  { id: 'faq', label: '환경별 차이·FAQ' },
];

/**
 * `/orders` 상단에서 열고 닫는 4탭 WAI-ARIA 대화형 주문·체결 도움말 패널.
 * `KIS 모의 원장`(현재 원장·지난 KIS 실행 기록)과 `DEMO 주문`의 조회·필터·정정·감사·내보내기 원칙을 안내한다.
 */
export function OrdersHelpPanel({
  panelId,
  onClose,
}: {
  panelId: string;
  onClose: () => void;
}) {
  const [activeTab, setActiveTab] = useState<OrdersHelpTabId>('workflow');
  const tabRefs = useRef<Partial<Record<OrdersHelpTabId, HTMLButtonElement | null>>>({});

  function moveTab(nextIndex: number) {
    const normalized = (nextIndex + ORDERS_HELP_TABS.length) % ORDERS_HELP_TABS.length;
    const nextTab = ORDERS_HELP_TABS[normalized].id;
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
      moveTab(ORDERS_HELP_TABS.length - 1);
    }
  }

  return (
    <section
      id={panelId}
      className="orders-help"
      role="region"
      aria-label="주문·체결 사용방법 도움말"
    >
      <div className="orders-help-head">
        <div>
          <h2>주문·체결 사용방법</h2>
          <p className="orders-help-sub">
            KIS 모의 원장(현재 원장·지난 실행 기록)과 DEMO 주문을 안전하게 조회·필터링하고 감사 이력·내보내기·정정을
            다루는 핵심 절차를 정리했습니다. 단축키: <code>/</code> 검색, <code>?</code> 도움말, <code>Esc</code> 닫기.
          </p>
        </div>
        <button type="button" className="button secondary small-button" onClick={onClose}>
          <X size={14} aria-hidden="true" />
          닫기
        </button>
      </div>

      <div className="orders-help-tabs" role="tablist" aria-label="주문·체결 도움말 분류">
        {ORDERS_HELP_TABS.map((tab, index) => {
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
              className={'orders-help-tab' + (selected ? ' active' : '')}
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
        className="orders-help-body"
      >
        <ol className="orders-help-steps">
          <li>
            <span className="orders-help-step-no">1단계</span>
            <h3>2축 원장 환경 선택 (KIS 기본 · DEMO 전환)</h3>
            <p>
              상단 2축 전환에서 기본 화면인 <strong>KIS 모의 원장</strong>(하위 <strong>현재 원장</strong> ·{' '}
              <strong>지난 KIS 실행 기록</strong>)과 로컬 연습용 <strong>DEMO 주문</strong> 중 확인할 범위를 먼저
              고릅니다.
            </p>
          </li>
          <li>
            <span className="orders-help-step-no">2단계</span>
            <h3>다차원 필터 · 식별자 검색 · 로컬 내보내기</h3>
            <p>
              종목명·6자리 코드와 상태 필터에 더해 통합 툴바에서 매매 방향(매수·매도), 주문 출처(수동·일반·전략·장전
              포트폴리오), 주문 유형(지정가·시장가), KST 기간과 정렬을 조합합니다. 거래일(<code>YYYY-MM-DD</code> 또는{' '}
              <code>YYYYMMDD</code>)을 입력하면 해당 거래일 주문만 필터링되며, 지난 실행 기록에서 개인 식별자인{' '}
              <code>앱 요청 ID</code>(<code>requestId</code>)나 <code>증권사 주문번호</code>(<code>brokerId</code>)로
              검색해 일치할 때만 해당 주문 상세가 자동으로 펼쳐집니다. 현재 필터·정렬 결과는 CSV·JSON으로 서버 요청 없이
              내보낼 수 있습니다.
            </p>
          </li>
          <li>
            <span className="orders-help-step-no">3단계</span>
            <h3>DEMO 미체결 정정·취소 · 봉 재생 · 보존 요청 대조</h3>
            <p>
              DEMO 미체결 지정가 주문은 행 안에서 가격·수량을 즉시 인라인 정정하거나 취소해 예약 현금·수량을 해제할 수
              있고, <strong>다음 데모 봉 재생</strong>으로 체결 조건을 평가합니다. 브라우저에 보존된 미확인 요청(
              <code>demo-order-pending</code>)이 있으면 하단 대조 배너에서 원장 접수 여부를 자동 확인합니다.
            </p>
          </li>
          <li>
            <span className="orders-help-step-no">4단계</span>
            <h3>KIS 단건 감사 이력 및 /paper 복구 이동</h3>
            <p>
              현재 KIS 모의 원장의 각 주문 상세에서 <strong>감사 이력 보기</strong>를 누르면 화이트리스트 타임라인만
              단건 조회합니다. 불명·전송 중 주문의 실제 증권사 대조와 취소·복구 실행은 각 행의 링크 또는 하단 허브에서{' '}
              <code>/paper</code>로 이동해 진행합니다.
            </p>
          </li>
        </ol>
      </div>

      <div
        id={`${panelId}-panel-status-fill`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-status-fill`}
        tabIndex={activeTab === 'status-fill' ? 0 : undefined}
        hidden={activeTab !== 'status-fill'}
        className="orders-help-body"
      >
        <div className="orders-help-grid">
          <article className="orders-help-card">
            <h3>주문 / 체결 / 잔량 수량 불변식</h3>
            <p>
              모든 주문은 <code>filled + remaining &lt;= qty</code> 수량 불변식을 만족해야 원장에 반영됩니다. 전량
              체결은 잔량이 0주이며, 부분체결 후 잔량 취소가 확정되면 체결 수량은 유지되고 잔량만 0주로 정리됩니다.
              확인된 취소 수량이 있는 KIS 주문은 상세에 <strong>취소 확인 수량</strong>을 별도로 표시합니다.
            </p>
          </article>
          <article className="orders-help-card">
            <h3>DEMO 지정가·시장가 체결 · 정정 · 수수료 · 거래세</h3>
            <p>
              DEMO 지정가는 다음 봉에서 조건 충족 시 체결되고, 시장가는 현재 합성 시세로 즉시 체결됩니다. 체결 금액의{' '}
              <code>0.015%</code>(올림) 수수료와 국내주식 매도 시 2026년 기준 거래세 <code>0.20%</code>(절사, ETF 면제)가
              반영되며, 미체결 지정가 주문은 버전 토큰(<code>expectedRevisedAt</code>)을 고정해 동시 수정 충돌을 방지하며
              정정할 수 있습니다.
            </p>
          </article>
          <article className="orders-help-card">
            <h3>KIS 7종 주문 상태 · 평균 체결단가 · 상한 캡</h3>
            <p>
              KIS 모의 원장은 <strong>전송 중</strong>, <strong>접수 · 미체결</strong>, <strong>부분체결</strong>,{' '}
              <strong>체결</strong>, <strong>취소</strong>, <strong>응답 불명 · 대조 필요</strong>,{' '}
              <strong>거부 · 미접수</strong> 7종 상태를 구분합니다. 평균 체결단가는 유일 일치 체결금액 근거가 있을 때만
              표시하며, 근거가 없으면 지정가로 대체하지 않고 <strong>미확인</strong>으로 둡니다. 수수료는 현재 KIS 원장에
              미제공입니다.
            </p>
          </article>
          <article className="orders-help-card">
            <h3>주문 출처 (장전 포트폴리오 · 전략 · 수동·일반 · 미확인)</h3>
            <p>
              장전 포트폴리오, 전략 자동 주문(<code>strategy</code> 메타데이터 보존), 수동·일반 모의 주문을 구분해
              표시합니다. 구형 원장 DB처럼 출처 테이블 근거가 없는 기록은 수동으로 단정하지 않고{' '}
              <strong>출처 미확인</strong>으로 표시합니다.
            </p>
          </article>
        </div>
      </div>

      <div
        id={`${panelId}-panel-ledger-safety`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-ledger-safety`}
        tabIndex={activeTab === 'ledger-safety' ? 0 : undefined}
        hidden={activeTab !== 'ledger-safety'}
        className="orders-help-body"
      >
        <div className="orders-help-grid">
          <article className="orders-help-card">
            <h3>읽기 전용 무부작용(Zero-Mutation Read) 원칙</h3>
            <p>
              <code>/orders</code> 화면 진입, 탭·필터·정렬·페이지 전환, 상세 펼치기, 내보내기 과정에서 증권사 주문 전송,
              취소, 자동 대조 <code>POST</code> 요청을 절대 발생시키지 않습니다. KIS 원장과 감사 타임라인 확인은 오직 로컬
              저장소 읽기(<code>GET</code>)로만 동작합니다.
            </p>
          </article>
          <article className="orders-help-card">
            <h3>3가지 KST 시각 출처 엄격 분리</h3>
            <p>
              <code>로컬 원장 읽기 (KST)</code>는 서버 기준 시계로 로컬 DB를 읽은 시각,{' '}
              <code>주문별 KIS 확인 (KST)</code>(<code>lastMatchedAt</code>)은 증권사 응답과 일치한 마지막 대조 시각,{' '}
              <code>체결 근거 확인 (KST)</code>(<code>executionObservedAt</code>)은 체결금액·취소수량 근거를 관측한
              시각이며 실제 체결 시각과 다를 수 있습니다.
            </p>
          </article>
          <article className="orders-help-card">
            <h3>읽기 실패 · 스키마 오류 시 이전 원장 보존</h3>
            <p>
              네트워크 장애나 손상된 응답 스키마로 다시 읽기가 실패하면 마지막 정상 스냅샷을 유지하고 오류 경고를
              표시합니다. 최초 미조회·실패 상태에서는 빈 목록 안내와 내보내기를 모두 차단해 0건으로 오인하지 않도록
              보호합니다.
            </p>
          </article>
          <article className="orders-help-card">
            <h3>실시간 WebSocket 체결통보와 REST 대조 보호</h3>
            <p>
              현재 실행 KIS 원장은 실시간 체결통보나 REST 대조(<code>reconciledAt</code>)가 갱신될 때 자동으로 최신
              저장본을 다시 읽습니다. 반면 <strong>지난 KIS 실행 기록</strong>은 과거 감사 스냅샷이므로 현재 세션 실시간
              갱신에 영향을 받지 않으며, 단건 감사 API도 호출하지 않습니다.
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
        className="orders-help-body"
      >
        <div className="orders-help-faq">
          <article className="orders-help-card">
            <h3>Q. KIS 모의 원장에 직접 취소 버튼 대신 /paper 링크만 둔 이유는 무엇인가요?</h3>
            <p>
              KIS 모의 주문 취소와 불명 복구는 당일 증권사 원장 대조, 실시간 연결 상태, 증거 스냅샷 확인을 거쳐야 중복
              취소나 오연결을 막을 수 있습니다. 읽기 화면인 <code>/orders</code>에서는 실수 클릭을 원천 차단하고 전용
              복구·취소 절차가 있는 <code>/paper</code>로 안전하게 연결합니다.
            </p>
          </article>
          <article className="orders-help-card">
            <h3>Q. &apos;주문별 KIS 확인 (KST)&apos;이 &apos;미확인&apos;으로 표시되는 이유와 대조 방법은 무엇인가요?</h3>
            <p>
              주문 전송 직후 응답이 지연·단절되었거나 아직 당일 증권사 원장 대조를 거치지 않은 주문은 확인 시각이 기록되지
              않아 <strong>미확인</strong>으로 표시됩니다. <code>/paper</code> 화면에서 <strong>계좌·주문 조회</strong>로
              당일 원장을 대조하면 확인 시각과 최종 상태가 반영됩니다.
            </p>
          </article>
          <article className="orders-help-card">
            <h3>Q. KIS 원장에서 평균 체결단가와 수수료는 어떻게 표시되나요?</h3>
            <p>
              평균 체결단가는 저장된 로컬 대조 근거에서 유일하게 일치한 누적 체결금액(<code>fillAmount</code>)과 체결수량이
              모두 확인된 주문에 한해 계산해 표시하며, 근거가 없으면 지정가로 대체하지 않고 <strong>미확인</strong>으로
              둡니다. 수수료는 현재 KIS 원장에 미제공이며 DEMO 수수료율로 추정하지 않습니다. 실제 평가손익과 보유 평균
              매입가는 계좌 잔고 조회(<code>/settings</code> · <code>/paper</code>)에서 확인하세요.
            </p>
          </article>
          <article className="orders-help-card">
            <h3>Q. /trade?mode=demo 미확인 요청(demo-order-pending)을 /orders에서 어떻게 대조하나요?</h3>
            <p>
              <code>/trade?mode=demo</code>에서 주문 응답이 끊기면 브라우저 <code>sessionStorage</code>(
              <code>demo-order-pending</code>)에 요청 ID가 보존됩니다. <code>/orders?view=demo</code> 탭을 열면 하단{' '}
              <strong>보존된 DEMO 요청 원장 대조</strong> 배너가 로컬 원장과 자동 비교해 접수 완료 여부와 재시도 가능
              여부를 즉시 알려줍니다.
            </p>
          </article>
          <article className="orders-help-card">
            <h3>Q. &apos;지난 KIS 실행 기록&apos;의 &apos;일부 원장을 읽지 못했습니다&apos; 경고는 무엇을 의미하나요?</h3>
            <p>
              연결된 과거 실행 원장 파일 중 일부가 이동·삭제되었거나 손상되어 읽지 못했을 때 나타납니다. 정상적으로 읽힌
              나머지 실행 원장의 주문은 계속 확인할 수 있으며, 누락된 원장 이름은 경고 배너에 표시되므로 파일 경로와 권한을
              점검한 뒤 <strong>원장 다시 읽기</strong>를 실행하세요.
            </p>
          </article>
          <article className="orders-help-card">
            <h3>Q. /orders 상단 실현손익 요약이 /portfolio 매매 손익 탭과 건수가 다를 수 있는 이유는 무엇인가요?</h3>
            <p>
              <code>/orders</code>의 실현손익 요약은 추가 API 호출 없이 <strong>현재 탭에 로드된 로컬 원장</strong>만
              기준으로 FIFO 매칭을 계산합니다. 반면 <code>/portfolio?tab=trades</code>는 아카이브와 정규화 체결 원장을
              포함한 <strong>전체 계좌 통합 체결 원장</strong>을 기준으로 집계하므로, 과거 체결이 누적된 경우 두 화면의
              집계 범위가 다를 수 있습니다.
            </p>
          </article>
        </div>
      </div>
    </section>
  );
}
