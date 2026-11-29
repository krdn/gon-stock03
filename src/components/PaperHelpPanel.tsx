import { useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import { X } from 'lucide-react';

/** KIS 모의 매매 사용방법 도움말 탭 식별자. */
export type PaperHelpTabId = 'start' | 'idempotency' | 'approval' | 'limits';

/** 4탭 WAI-ARIA KIS 모의 매매 도움말 탭 목록. */
export const PAPER_HELP_TABS: { id: PaperHelpTabId; label: string }[] = [
  { id: 'start', label: '처음부터 따라하기' },
  { id: 'idempotency', label: '멱등 요청·응답 불명 복구' },
  { id: 'approval', label: '1회 승인·잔량 취소·실시간 대조' },
  { id: 'limits', label: '한도·호가·보안 경계·FAQ' },
];

/**
 * `/paper` 상단 초슬림 컨트롤 바에서 열고 닫는 4탭 WAI-ARIA KIS 모의 매매 사용방법 도움말 패널.
 * 기본 접힘 상태로 배치되며, 화살표 좌우·Home·End 로빙 탭인덱스와 Escape 포커스 복귀를 지원한다.
 * 도움말 조작 중에는 서버 조회·쓰기 요청을 절대 발생시키지 않는다.
 */
export function PaperHelpPanel({
  panelId,
  onClose,
}: {
  panelId: string;
  onClose: () => void;
}) {
  const [activeTab, setActiveTab] = useState<PaperHelpTabId>('start');
  const tabRefs = useRef<Partial<Record<PaperHelpTabId, HTMLButtonElement | null>>>({});

  function moveTab(nextIndex: number) {
    const normalized = (nextIndex + PAPER_HELP_TABS.length) % PAPER_HELP_TABS.length;
    const nextTab = PAPER_HELP_TABS[normalized].id;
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
      moveTab(PAPER_HELP_TABS.length - 1);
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
      className="paper-help"
      role="region"
      aria-label="KIS 모의 매매 사용방법 도움말"
      onKeyDown={handlePanelKeyDown}
    >
      <div className="paper-help-head">
        <div>
          <h3>KIS 모의 매매 사용방법</h3>
          <p className="paper-help-sub">
            6자리 종목 조회부터 주문 확인·전송, 멱등 요청 보존과 2단계 응답 불명 복구, 1회 승인·한정 잔량 취소·실시간
            대조, 서버 최종 한도·호가 규칙과 비밀값 0바이트 진단 백업 경계를 안내합니다.
          </p>
        </div>
        <button type="button" className="button secondary small-button" onClick={onClose}>
          <X size={14} aria-hidden="true" />
          닫기
        </button>
      </div>

      <div className="paper-help-tabs" role="tablist" aria-label="KIS 모의 매매 도움말 분류">
        {PAPER_HELP_TABS.map((tab, index) => {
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
              className={'paper-help-tab' + (selected ? ' active' : '')}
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
        className="paper-help-body"
      >
        <ol className="paper-help-steps">
          <li>
            <span className="paper-help-step-no">1단계</span>
            <h4>6자리 종목 조회 (REST 수동 갱신)</h4>
            <p>
              숫자 6자리 종목코드를 직접 입력하거나 보유·관심 빠른 선택 칩을 고른 뒤 <strong>시세·일봉 조회</strong>를
              누릅니다. 현재가, 상·하한가 가격제한폭 위치, 호가단위(<code>tickSize</code>), 거래정지·정리매매 상태와
              수정 일봉 추세를 확인하세요.
            </p>
          </li>
          <li>
            <span className="paper-help-step-no">2단계</span>
            <h4>주문 티켓 입력 · 확인 다이얼로그</h4>
            <p>
              매수·매도 방향과 지정가·수량(스텝퍼 보조)을 입력하고 비차단 <strong>클라이언트 추정 사전 점검</strong>을
              참고한 뒤 <strong>KIS 모의 주문 확인</strong>을 누릅니다. 확인 창에서 종목·단가·수량·요청 ID를 재확인 후{' '}
              <strong>KIS 모의 주문 전송</strong>으로 모의 서버에 접수합니다.
            </p>
          </li>
          <li>
            <span className="paper-help-step-no">3단계</span>
            <h4>주문 접수 ≠ 체결 완료 · 계좌·당일 주문 대조</h4>
            <p>
              모의 주문 접수는 체결 완료가 아닙니다. 전송 후 <strong>계좌·주문 조회</strong>를 눌러 KIS 모의 예수금,
              보유종목, 당일 주문표의 체결·잔량·취소확인 수량과 앱 주문 원장의 일치 여부를 반드시 대조하세요.
            </p>
          </li>
          <li>
            <span className="paper-help-step-no">4단계</span>
            <h4>온디맨드 감사 이력 · 로컬 진단 백업</h4>
            <p>
              특정 주문의 상태 전이가 필요하면 앱 원장 행의 <strong>감사 이력 보기</strong>를 눌러 단건 타임라인을
              조회합니다. 점검 기록이 필요할 때는 하단 <strong>로컬 진단 백업</strong>에서 비밀값·주문번호 0바이트
              JSON·CSV·요약을 저장할 수 있습니다.
            </p>
          </li>
        </ol>
      </div>

      <div
        id={`${panelId}-panel-idempotency`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-idempotency`}
        tabIndex={activeTab === 'idempotency' ? 0 : undefined}
        hidden={activeTab !== 'idempotency'}
        className="paper-help-body"
      >
        <div className="paper-help-grid">
          <article className="paper-help-card">
            <h4>고유 requestId · kis-paper-pending 보존</h4>
            <p>
              주문 전송 직전 고유 <code>requestId</code>와 주문 내용을 브라우저 <code>sessionStorage</code>(
              <code>kis-paper-pending</code>)에 기록합니다. 응답 유실 시 새 주문을 차단하며 자동 재전송하지 않습니다.{' '}
              <strong>저장 원장 다시 읽기</strong>로 접수 여부를 먼저 확인하고, 필요할 때만{' '}
              <strong>동일 요청 확인</strong>으로 같은 <code>requestId</code>를 다시 확인합니다.
            </p>
          </article>
          <article className="paper-help-card">
            <h4>1단계 · 불명 복구 조회 (inspect)</h4>
            <p>
              주문번호 없이 응답 불명(<code>unknown</code>)으로 남은 주문은 <strong>불명 복구 조회</strong>로 KIS 모의
              계좌와 해당 거래일 주문을 대조해 근거(<code>evidenceId</code>)를 남깁니다. 조회는 주문 전송이 아니며,
              후보가 0건이거나 2건 이상이면 불명 상태를 그대로 유지합니다.
            </p>
          </article>
          <article className="paper-help-card">
            <h4>2단계 · KIS 앱 대조 후 선택 주문 연결 (confirm)</h4>
            <p>
              일치 후보가 유일한 1건일 때만 KIS 모의 앱의 주문번호·거래일·종목·방향·수량·가격을 직접 확인하고 체크한 뒤{' '}
              <strong>선택 주문 연결</strong>을 실행합니다. 연결은 기본 5분(정책 설정 시 지정 복구 유효시간) 안에
              완료해야 하며, 서버가 최신 KIS 조회를 한 번 더 대조해 확정합니다.
            </p>
          </article>
          <article className="paper-help-card">
            <h4>전송 중 재시작 · 미확정 주문 신규 차단</h4>
            <p>
              전송 중(<code>sending</code>)이나 응답 불명(<code>unknown</code>) 주문이 1건이라도 있으면 중복 전송을
              막기 위해 신규 모의 주문이 전면 차단됩니다. 서버 재시작 시에도 미확정 주문은 <code>unknown</code>으로
              보존되므로 대조 완료 후 다음 주문을 진행하세요.
            </p>
          </article>
        </div>
      </div>

      <div
        id={`${panelId}-panel-approval`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-approval`}
        tabIndex={activeTab === 'approval' ? 0 : undefined}
        hidden={activeTab !== 'approval'}
        className="paper-help-body"
      >
        <div className="paper-help-grid">
          <article className="paper-help-card">
            <h4>1회 승인 계약 (minimumRun)</h4>
            <p>
              전용 1회 승인 원장으로 기동하면 승인 종목·방향·주문 방식(지정가 <code>current</code>·
              <code>cappedCurrent</code>·<code>fixed</code>·<code>lower</code> 또는 시장가)이 고정됩니다. 적용 수량
              상한은 <code>Math.min(수동 한도, 승인 상한)</code>이며, 주문 소진 뒤에는 긴급정지가 켜지고 관측 시간 동안
              요청이 제한됩니다. 조건 준비는 <Link to="/settings/trading">매매 설정</Link>에서 진행합니다.
            </p>
          </article>
          <article className="paper-help-card">
            <h4>KIS 모의 정정·취소 409 미지원 경계</h4>
            <p>
              한국투자증권 모의투자(VTS)는 정정·취소 전 필수 가능수량 조회 API(<code>inquire-psbl-rvsecncl</code>)를
              지원하지 않습니다. 일반 모의 계좌에서 API 정정·취소는 <code>409</code>로 차단되므로 KIS 모의 앱에서 수동
              처리한 뒤 <strong>계좌·주문 조회</strong>로 대조하세요.
            </p>
          </article>
          <article className="paper-help-card">
            <h4>승인 원주문 1회 한정 잔량 취소 (cancelProbe)</h4>
            <p>
              1회 승인 계약에 잔량 취소 검증(<code>cancelProbe</code>)이 포함된 경우에만 승인 원주문의 미체결 잔량을
              유효시간 안에 1회 한정으로 취소 요청할 수 있습니다. 요청 직후 자동으로 당일 주문을 재조회해 체결·취소확인·잔량
              수량을 확인합니다.
            </p>
          </article>
          <article className="paper-help-card">
            <h4>실시간 WebSocket 끊김·재시작·종목 불일치 차단</h4>
            <p>
              실시간 대조가 요구되는 세션에서는 연결 끊김, 재시작, 시세 지연, 주문 대상과 실시간 구독 종목 불일치 중
              하나라도 발생하면 신규 주문이 차단됩니다. <strong>실시간 REST 대조</strong>가 완료되고 시세가 신선할 때만
              실시간 게이트가 열립니다.
            </p>
          </article>
        </div>
      </div>

      <div
        id={`${panelId}-panel-limits`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-limits`}
        tabIndex={activeTab === 'limits' ? 0 : undefined}
        hidden={activeTab !== 'limits'}
        className="paper-help-body"
      >
        <div className="paper-help-faq">
          <article className="paper-help-card">
            <h4>Q. 서버가 최종 주문 시 검사하는 한도와 호가 규칙은 무엇인가요?</h4>
            <p>
              로컬 서버(<code>server/paper.ts</code>)는 전송 직전 1회 주문 한도(<code>maxOrder</code>, 시장가는 상한가
              기준), 종목별 투자 한도(<code>maxPosition</code> = 보유 평가 + 당일 미체결 매수 + 주문금액), 당일 손실 한도(
              <code>dailyLoss</code>, 당일 기준자산 대비 평가손실), 가격제한폭(<code>lower</code>–<code>upper</code>),
              호가단위(<code>tickSize</code>), 거래정지·정리매매, 그리고 KIS 미수 없는 매수가능수량(
              <code>buyingPower</code>)을 모두 다시 검증합니다.
            </p>
          </article>
          <article className="paper-help-card">
            <h4>Q. 주문 패널의 사전 점검(Pre-Flight) 경고가 뜨면 버튼이 잠기나요?</h4>
            <p>
              아니요. 사전 점검은 화면에서 계산하는 <strong>클라이언트 추정</strong> 참고 안내이며 제출 버튼을 새로
              차단하지 않습니다. 최신 시세, 미수 없는 매수가능수량, 서버 기준자산과 한도는 주문 전송 시 KIS·로컬 서버가
              최종 판정합니다.
            </p>
          </article>
          <article className="paper-help-card">
            <h4>Q. 감사 이력은 자동으로 모두 불러오나요?</h4>
            <p>
              아니요. 초기 진입·새로고침·폴링에서는 <code>GET /api/kis/audit</code>를 호출하지 않습니다. 원장 행의{' '}
              <strong>감사 이력 보기</strong>를 눌렀을 때만 해당 요청 1건을 조회해 시각·행위자·상태 전이·근거 건수 요약만
              최신 20건까지 표시하며, 원문 <code>evidence</code> JSON은 노출하거나 저장하지 않습니다.
            </p>
          </article>
          <article className="paper-help-card">
            <h4>Q. 로컬 진단 백업에 비밀값이나 KIS 주문번호가 들어가나요?</h4>
            <p>
              아니요. JSON·CSV·Markdown 요약 백업은 브라우저 내부에서 화이트리스트 요약 필드만 직렬화합니다. API
              키·시크릿·토큰·계좌번호는 물론 KIS 증권사 주문번호(<code>brokerId</code>), 조직번호(
              <code>organization</code>), 감사 <code>evidence</code> 원문도 <strong>0바이트</strong> 제외되며 서버
              기준 시각(<code>serverNow</code>)이 없으면 파일명에 <code>undated</code>를 사용합니다.
            </p>
          </article>
        </div>
      </div>
    </section>
  );
}
