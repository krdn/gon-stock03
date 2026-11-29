import { useRef, useState, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';

/** 데이터 상태 사용방법 도움말 탭 식별자. */
export type DataInventoryHelpTabId = 'workflow' | 'sources' | 'quality' | 'faq';

/** 4탭 WAI-ARIA 데이터 상태 도움말 탭 목록. */
export const DATA_INVENTORY_HELP_TABS: { id: DataInventoryHelpTabId; label: string }[] = [
  { id: 'workflow', label: '처음부터 따라하기' },
  { id: 'sources', label: '데이터 출처·주가 정책·동기화 티어 사전' },
  { id: 'quality', label: '품질 판정·사유 코드·검증 한계 사전' },
  { id: 'faq', label: '교차 추적·백업·안전 경계·FAQ' },
];

/**
 * `/data` 상단에서 열고 닫는 4탭 WAI-ARIA 대화형 데이터 상태 도움말 패널.
 * 데이터 건전성 점검 절차, 출처·주가 정책·동기화 티어, 품질 판정·사유 코드·검증 한계,
 * 교차 추적·로컬 백업·읽기 전용 안전 경계를 안내한다.
 */
export function DataInventoryHelpPanel({
  panelId,
  onClose,
}: {
  panelId: string;
  onClose: () => void;
}) {
  const [activeTab, setActiveTab] = useState<DataInventoryHelpTabId>('workflow');
  const tabRefs = useRef<Partial<Record<DataInventoryHelpTabId, HTMLButtonElement | null>>>({});

  function moveTab(nextIndex: number) {
    const normalized = (nextIndex + DATA_INVENTORY_HELP_TABS.length) % DATA_INVENTORY_HELP_TABS.length;
    const nextTab = DATA_INVENTORY_HELP_TABS[normalized].id;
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
      moveTab(DATA_INVENTORY_HELP_TABS.length - 1);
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
      className="data-help"
      role="region"
      aria-label="데이터 상태 사용방법 도움말"
      onKeyDown={handlePanelKeyDown}
    >
      <div className="data-help-head">
        <div>
          <h3>데이터 상태 사용방법</h3>
          <p className="data-help-sub">
            상단 4카드 데이터 건전성 HUD 점검, 동기화·경고 코드 확인, 공개 마스터와 KIS 일봉 다차원 탐색·OHLCV
            검사, 운용 종목 커버리지 진단과 읽기 전용 JSON·CSV 로컬 백업 절차를 정리했습니다.
          </p>
        </div>
        <button type="button" className="button secondary small-button" onClick={onClose}>
          <X size={14} aria-hidden="true" />
          닫기
        </button>
      </div>

      <div className="data-help-tabs" role="tablist" aria-label="데이터 상태 도움말 분류">
        {DATA_INVENTORY_HELP_TABS.map((tab, index) => {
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
              className={'data-help-tab' + (selected ? ' active' : '')}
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
        className="data-help-body"
      >
        <ol className="data-help-steps">
          <li>
            <span className="data-help-step-no">1단계</span>
            <h4>상단 4카드 HUD에서 데이터 건전성부터 점검</h4>
            <p>
              <strong>시세 동기화 · 장전 스캔</strong>, <strong>공개 마스터 무결성</strong>,{' '}
              <strong>KIS 저장 일봉 품질</strong>, <strong>실시간 수신 · 주문 게이트</strong> 4개 카드로 현재 상태를
              먼저 확인합니다. 오류·미완료 일봉이 있으면 3번째 카드의 <strong>문제 기록만 보기</strong> 버튼으로 바로
              필터링합니다.
            </p>
          </li>
          <li>
            <span className="data-help-step-no">2단계</span>
            <h4>최근 시세 동기화·경고 코드·장전 스캔 확인</h4>
            <p>
              <code>#inventory-sync</code>에서 통과율·소요 시간·사유 코드를 점검하고, 실패·제외·거래정지·달력 불일치
              종목이 있으면 이상 상세를 펼쳐 확인합니다. 이력 항목의 <strong>수집 일봉 N건 보기</strong>를 누르면 해당
              실행과 연결된 일봉만 즉시 교차 추적합니다.
            </p>
          </li>
          <li>
            <span className="data-help-step-no">3단계</span>
            <h4>공개 마스터 검증 및 KIS 일봉·OHLCV 점검</h4>
            <p>
              <code>#inventory-master</code>에서 <code>KOSPI</code>·<code>KOSDAQ</code> 출처 검증과 SHA-256 지문,
              거래정지·정리매매·제외 미리보기를 확인합니다. <code>#inventory-daily</code>에서는 검색·품질·주가
              정책·출처·정렬로 기록을 좁히고 구간 요약과 저장 거래일 OHLCV 테이블을 점검합니다.
            </p>
          </li>
          <li>
            <span className="data-help-step-no">4단계</span>
            <h4>커버리지·DEMO 경계 확인 및 로컬 백업</h4>
            <p>
              <code>#inventory-demo</code>에서 합성 데이터가 실제 과거가 아님을 확인하고 동일 코드 KIS 일봉 확보 여부와
              대조합니다. 하단 <code>#inventory-hub</code>에서 운용 종목 일봉 커버리지와 4축 건강도를 점검하고
              JSON·CSV로 안전하게 로컬 백업합니다.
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
        className="data-help-body"
      >
        <div className="data-help-grid">
          <article className="data-help-card">
            <h4>KIS 공개 마스터 출처 3종 · SHA-256 원자적 교체</h4>
            <p>
              마스터 출처는 공식 다운로드 주소와 64자리 SHA-256 해시 검증 여부에 따라{' '}
              <strong>KIS 공개 종목 마스터</strong>, <strong>합성 예시 목록</strong>,{' '}
              <strong>목록 출처 미확인</strong> 3종으로 판정합니다. 갱신 실패 시 기존 스냅샷을 유지하며 성공한
              스냅샷만 원자적으로 교체합니다.
            </p>
          </article>
          <article className="data-help-card">
            <h4>KIS 모의 일봉 vs DEMO 합성 엄격 분리</h4>
            <p>
              KIS 모의 REST API(<code>kis-rest</code>)로 수집해 로컬에 저장한 일봉은 <code>#inventory-daily</code>에,
              시뮬레이션 전용 합성 데이터는 <code>#inventory-demo</code>에 완전히 분리해 표시합니다. 합성 봉은 KIS
              저장 일봉 목록이나 백테스트 저장 일봉 출처에 섞이지 않습니다.
            </p>
          </article>
          <article className="data-help-card">
            <h4>주가 정책: 수정주가(adjusted) vs 원주가(raw)</h4>
            <p>
              <strong>수정주가</strong>는 액면분할·유무상증자 등 권리 변동이 반영된 시계열이고,{' '}
              <strong>원주가</strong>는 당시 거래 가격 그대로입니다. 같은 종목과 기간이라도 주가 정책이 다르면 별도
              수집 기록으로 저장·대조하며 백테스트에서도 정책이 일치하는 기록만 선택합니다.
            </p>
          </article>
          <article className="data-help-card">
            <h4>동기화 티어(Tier 1 / Tier 2) · 우선 범위 고지</h4>
            <p>
              <strong>Tier 1(우선 확보 대상)</strong>은 기준 ETF(<code>069500</code>, <code>229200</code>) → KIS
              보유종목 → 이월 종목 → 최근 장전 후보 순으로 채우며, 상한(기본 30·최대 50종목)을 넘기면{' '}
              <code>tier1Truncated</code>/<code>omitted</code>로 제외 기록됩니다.{' '}
              <strong>Tier 2(남은 슬롯 보충)</strong>는 관심종목 → 전략 대상 종목(KIS 모의 전략 우선) → 기본 시드
              순으로 남은 슬롯을 채우며, 모든 요약은 <strong>우선 범위 수집 기준(범위 밖 미검증)</strong> 고지를
              유지합니다.
            </p>
          </article>
        </div>
      </div>

      <div
        id={`${panelId}-panel-quality`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-quality`}
        tabIndex={activeTab === 'quality' ? 0 : undefined}
        hidden={activeTab !== 'quality'}
        className="data-help-body"
      >
        <div className="data-help-grid">
          <article className="data-help-card">
            <h4>일봉 품질 4종 · 중복 제거 · 빈 응답 · 평일 누락 후보</h4>
            <p>
              일봉 품질은 <strong>입력 달력 대조 통과</strong>(<code>passed</code>),{' '}
              <strong>입력 달력 불일치</strong>(<code>failed</code>), <strong>달력 미검증</strong>(
              <code>unverified</code>), <strong>대조 대기</strong>(<code>pending</code>) 4단계로 나뉩니다. 품질
              상세에서 중복 제거 건수, 빈 응답 구간, 달력 미제공 시 평일 누락 후보를 확인할 수 있습니다.
            </p>
          </article>
          <article className="data-help-card">
            <h4>시세 동기화 사유 코드 사전</h4>
            <p>
              <code>BEFORE_CLOSE_BUFFER</code>(장 마감 버퍼 전), <code>KIS_UNCONFIGURED</code>(KIS 설정 미주입),{' '}
              <code>COLLECTION_ACTIVE</code>(다른 수집 진행 중), <code>REFERENCE_UNAVAILABLE</code>(기준 종목 조회
              실패), <code>CALENDAR_UNVERIFIED</code>(거래일 달력 미검증), <code>SERVER_RESTART</code>(재시작 중단),{' '}
              <code>COLLECTION_FAILED</code>(수집 실패) 코드로 중단·스킵 원인을 구분합니다.
            </p>
          </article>
          <article className="data-help-card">
            <h4>검증 한계: 달력 대조 ≠ 가격 정확성·PIT 인증</h4>
            <p>
              입력 달력 대조 통과는 거래일 존재 여부만 대조한 결과이며, 체결 가격의 정확성이나 과거 시점(Point-in-Time)
              상장폐지·편입 이력까지 인증하지 않습니다. 또한 KIS 당일 분봉 API는 전일 데이터를 제공하지 않습니다.
            </p>
          </article>
          <article className="data-help-card">
            <h4>서버 기준 시각(serverNow) 신선도 원칙</h4>
            <p>
              일봉 신선도, 동기화 경과 시간, 실시간 시세 유효기간(<code>quoteSeconds</code>) 판정은 모두 로컬 서버
              기준 시각(<code>serverNow</code>)만 사용합니다. 서버 기준 시각이 유효하지 않으면 기기 시계로 대체하지
              않고 <strong>신선도 미확인</strong>·<strong>기준 시각 미확인</strong>·<strong>시세 신선도 미확인</strong>
              으로 정직하게 표시합니다.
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
        className="data-help-body"
      >
        <div className="data-help-faq">
          <article className="data-help-card">
            <h4>Q. 동기화 실행에서 수집된 일봉만 바로 교차 추적할 수 있나요?</h4>
            <p>
              네. <code>#inventory-sync</code>의 최근 동기화 이력을 펼쳤을 때 연결된 일봉(<code>syncRunId</code>)이
              있는 항목에는 <strong>수집 일봉 N건 보기</strong> 버튼이 표시됩니다. 클릭하면 해당 동기화 실행에서
              저장된 일봉만 필터링되고 <code>#inventory-daily</code>로 이동하며, 상단 추적 배너에서 언제든 해제할 수
              있습니다.
            </p>
          </article>
          <article className="data-help-card">
            <h4>Q. URL ?run·해시 복원과 프라이빗 검색어는 어떻게 동작하나요?</h4>
            <p>
              선택한 일봉 기록(<code>?run=</code>)과 섹션 해시(<code>#inventory-demo</code> 등)는 새로고침과 뒤로·앞으로
              가기 시 그대로 복원됩니다. 검색어·필터·정렬·동기화 추적 상태는 주소창에 노출하지 않고 브라우저{' '}
              <code>history.state</code>에 프라이빗하게 보존하며, 필터 때문에 현재 선택 기록이 숨겨져도 오류로 오표시하지
              않고 필터 초기화 안내를 제공합니다.
            </p>
          </article>
          <article className="data-help-card">
            <h4>Q. 로컬 JSON·CSV 백업과 undated 파일명은 무엇인가요?</h4>
            <p>
              진단 요약 JSON, 저장 일봉 목록 CSV, OHLCV CSV는 모두 브라우저 내부에서만 생성되며 계좌번호·토큰·비밀값은
              0바이트도 포함하지 않습니다. CSV는 UTF-8 BOM과 선행 제어문자·수식 기호(<code>=</code>·<code>+</code>·
              <code>-</code>·<code>@</code>·탭·줄바꿈) 앞 <code>&apos;</code> 이스케이프를 적용합니다. 서버 기준
              시각이 확인되지 않으면 기기 날짜 대신 <code>undated</code> 파일명으로 내려받습니다.
            </p>
          </article>
          <article className="data-help-card">
            <h4>Q. 이 화면에서 실수로 동기화·수집이나 주문이 실행되나요?</h4>
            <p>
              아니요. <code>/data</code>는 완전 읽기 전용 관제 화면입니다. 진입, 새로고침, 도움말, HUD 퀵 필터, 검색·정렬,
              페이지네이션, 지문 복사, 로컬 백업 등 모든 조작에서 서버 <code>POST</code>·<code>PUT</code>·
              <code>DELETE</code> 요청이 0건으로 유지됩니다.
            </p>
          </article>
          <article className="data-help-card">
            <h4>Q. 커버리지 진단에 &ldquo;KIS 저장 잔고 미확인&rdquo;이 뜨는 이유는?</h4>
            <p>
              KIS 모의 잔고가 전체 조회 완료(<code>ready</code> · <code>complete</code>)이고 신선한 상태일 때만 보유
              종목을 커버리지 모수에 포함합니다. 잔고가 미조회·만료·오류 상태라면 전체 완료로 단정하지 않고{' '}
              <strong>KIS 저장 잔고 미확인 — 관심종목·전략·DEMO 기준</strong>으로 분리 표기합니다.
            </p>
          </article>
        </div>
      </div>
    </section>
  );
}
