import { useRef, useState, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';

/** 매매일지 사용방법 도움말 탭 식별자. */
export type JournalHelpTabId = 'workflow' | 'framework' | 'storage-safety' | 'faq';

/** 4탭 WAI-ARIA 매매일지 도움말 탭 목록. */
export const JOURNAL_HELP_TABS: { id: JournalHelpTabId; label: string }[] = [
  { id: 'workflow', label: '처음부터 따라하기' },
  { id: 'framework', label: '복기 프레임워크·태그·템플릿 사전' },
  { id: 'storage-safety', label: '저장·초안 보존·원장 경계 사전' },
  { id: 'faq', label: '검색·필터·내보내기·FAQ' },
];

/**
 * `/journal` 상단에서 열고 닫는 4탭 WAI-ARIA 대화형 매매일지 도움말 패널.
 * 복기 작성 흐름, 구조화 태그·템플릿, 로컬 SQLite 보관 및 원장 경계, 프라이빗 검색과 로컬 백업을 안내한다.
 */
export function JournalHelpPanel({
  panelId,
  onClose,
}: {
  panelId: string;
  onClose: () => void;
}) {
  const [activeTab, setActiveTab] = useState<JournalHelpTabId>('workflow');
  const tabRefs = useRef<Partial<Record<JournalHelpTabId, HTMLButtonElement | null>>>({});

  function moveTab(nextIndex: number) {
    const normalized = (nextIndex + JOURNAL_HELP_TABS.length) % JOURNAL_HELP_TABS.length;
    const nextTab = JOURNAL_HELP_TABS[normalized].id;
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
      moveTab(JOURNAL_HELP_TABS.length - 1);
    }
  }

  return (
    <section
      id={panelId}
      className="journal-help"
      role="region"
      aria-label="매매일지 사용방법 도움말"
    >
      <div className="journal-help-head">
        <div>
          <h3>매매일지 사용방법</h3>
          <p className="journal-help-sub">
            구조화 복기 템플릿 작성, 다차원 필터·정렬, 로컬 SQLite 보관 및 초안 보호 원리, Markdown·CSV 로컬 백업
            방법을 정리했습니다.
          </p>
        </div>
        <button type="button" className="button secondary small-button" onClick={onClose}>
          <X size={14} aria-hidden="true" />
          닫기
        </button>
      </div>

      <div className="journal-help-tabs" role="tablist" aria-label="매매일지 도움말 분류">
        {JOURNAL_HELP_TABS.map((tab, index) => {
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
              className={'journal-help-tab' + (selected ? ' active' : '')}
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
        className="journal-help-body"
      >
        <ol className="journal-help-steps">
          <li>
            <span className="journal-help-step-no">1단계</span>
            <h4>종목 선택 · 맥락 확인 · 원클릭 템플릿 삽입</h4>
            <p>
              우측 <strong>기록 작성</strong>에서 종목을 고르면 하단 맥락 카드에서 DEMO 현재가·보유·체결 건수와 KIS
              저장 잔고 여부를 함께 확인합니다. 필요하면 4종 원클릭 복기 템플릿으로 구조화된 초안을 즉시 채웁니다.
            </p>
          </li>
          <li>
            <span className="journal-help-step-no">2단계</span>
            <h4>단축키 저장 (Ctrl/Cmd+Enter) · 글자수 점검</h4>
            <p>
              메모 입력창에서 <code>Ctrl+Enter</code>(macOS는 <code>Cmd+Enter</code>)를 누르거나{' '}
              <strong>일지 저장</strong> 버튼으로 저장합니다. 글자수 진행 바에서 2,000자 상한과 1,800자 주의 구간을
              실시간으로 확인할 수 있습니다.
            </p>
          </li>
          <li>
            <span className="journal-help-step-no">3단계</span>
            <h4>다차원 검색 · 대상/유형/기간 필터 · 4종 정렬</h4>
            <p>
              기록이 1건 이상 쌓이면 <strong>일지 검색</strong>, <strong>대상 필터</strong>,{' '}
              <strong>복기 유형 칩</strong>, <strong>KST 기간 필터</strong>, <strong>4종 정렬</strong>로 원하는
              복기를 빠르게 추립니다. 20건을 넘으면 페이지 이동 바가 자동으로 나타납니다.
            </p>
          </li>
          <li>
            <span className="journal-help-step-no">4단계</span>
            <h4>진단 허브 점검 · 로컬 백업 및 무부작용 읽기 원칙</h4>
            <p>
              하단 3카드 허브에서 보관 한도, 최근 7·30일 빈도, 미기록 보유·체결 종목을 점검하고 Markdown·CSV로 백업할
              수 있습니다. 화면 진입·도움말·필터·정렬·복사·내보내기 모두 서버 상태 변경(<code>POST</code>)이 0건인
              읽기 전용 동작입니다.
            </p>
          </li>
        </ol>
      </div>

      <div
        id={`${panelId}-panel-framework`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-framework`}
        tabIndex={activeTab === 'framework' ? 0 : undefined}
        hidden={activeTab !== 'framework'}
        className="journal-help-body"
      >
        <div className="journal-help-grid">
          <article className="journal-help-card">
            <h4>4종 구조화 태그 규칙</h4>
            <p>
              메모에 <code>[진입]</code>, <code>[청산]</code>, <code>[원칙]</code>, <code>[실수]</code> 태그를 넣으면
              카드 배지와 복기 유형 필터에 자동 분류됩니다. 태그 없이 작성해도 진입·익절·손절·원칙·실수 등 대표
              키워드로 함께 탐색됩니다.
            </p>
          </article>
          <article className="journal-help-card">
            <h4>4종 원클릭 복기 템플릿 활용법</h4>
            <p>
              <strong>진입 근거</strong>·<strong>청산 복기</strong>·<strong>원칙 점검</strong>·
              <strong>실수·교훈</strong> 버튼은 빈 초안에는 기본 틀을 채우고, 작성 중인 메모가 있으면 기존 내용 아래에
              안전하게 덧붙입니다(2,000자 상한 자동 보정).
            </p>
          </article>
          <article className="journal-help-card">
            <h4>미기록 보유 · 체결 종목 점검</h4>
            <p>
              하단 진단 허브는 로컬 상태가 최신일 때 DEMO 보유·체결 이력이나 KIS 저장 잔고에 있지만 일지가 0건인
              종목을 칩으로 보여줍니다. 칩을 누르면 해당 종목이 작성창에 바로 선택되고 메모 입력창으로 이동합니다.
            </p>
          </article>
          <article className="journal-help-card">
            <h4>카드 빠른 액션 · 초안 복제</h4>
            <p>
              각 기록 카드 하단에서 <strong>이 종목만 보기</strong>, <strong>DEMO 매매</strong>,{' '}
              <strong>KIS 모의</strong> 이동, 원문 <strong>복사</strong>, <strong>초안 복제</strong>를 바로 실행할 수
              있습니다. 본문은 HTML 실행 없이 순수 텍스트로 안전하게 표시됩니다.
            </p>
          </article>
        </div>
      </div>

      <div
        id={`${panelId}-panel-storage-safety`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-storage-safety`}
        tabIndex={activeTab === 'storage-safety' ? 0 : undefined}
        hidden={activeTab !== 'storage-safety'}
        className="journal-help-body"
      >
        <div className="journal-help-grid">
          <article className="journal-help-card">
            <h4>로컬 SQLite 영속 보관 및 한도</h4>
            <p>
              저장된 매매일지는 로컬 SQLite 데이터베이스에 영구 보존되어 브라우저 새로고침이나 서버 재시작 뒤에도
              유지됩니다. 보관 한도는 최대 <strong>2,000건</strong>, 메모당 최대 <strong>2,000자</strong>이며 한도에
              도달하면 신규 저장이 차단됩니다.
            </p>
          </article>
          <article className="journal-help-card">
            <h4>일지 vs DEMO/KIS 체결 원장 경계</h4>
            <p>
              매매일지는 매매 판단과 회고를 남기는 개인 기록입니다. DEMO 체결 이력이나 KIS 모의 원장과 분리되어
              보관되며, <strong>일지 저장은 주문 승인이나 실제 체결 증거가 아닙니다.</strong>
            </p>
          </article>
          <article className="journal-help-card">
            <h4>10초 Stale · 부분 수신(Partial) 보호</h4>
            <p>
              로컬 상태가 10초 이상 오래되었거나(Stale) 일부만 수신(Partial)된 상태에서는 불완전한 저장을 막기 위해
              저장 버튼이 잠기며, 작성 중이던 초안은 지워지지 않고 그대로 유지됩니다.
            </p>
          </article>
          <article className="journal-help-card">
            <h4>응답 미확인(Lost-ACK) · 초안 보호 (draftRevision)</h4>
            <p>
              저장 요청 중 네트워크 응답이 유실되거나 응답 전에 메모를 이어서 수정하면 내부 초안 버전(
              <code>draftRevision</code>)이 비교되어 새 입력이 절대 덮어써지지 않습니다. 중복 저장을 피하려면{' '}
              <strong>전체 기록 확인</strong>으로 목록을 먼저 재조회하세요.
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
        className="journal-help-body"
      >
        <div className="journal-help-faq">
          <article className="journal-help-card">
            <h4>Q. 검색어가 주소창(URL)에 남지 않는데 뒤로 가기 후에도 유지되나요?</h4>
            <p>
              네. 개인 메모 검색어가 URL이나 공유 링크에 노출되지 않도록 브라우저 <code>history.state</code>에만
              프라이빗하게 보관합니다. 같은 방문 기록 내 새로고침·앞으로/뒤로 가기 시 검색어가 복원되며,{' '}
              <strong>검색 지우기</strong>나 <strong>조건 지우기</strong>로 즉시 비울 수 있습니다.
            </p>
          </article>
          <article className="journal-help-card">
            <h4>Q. 오늘·최근 7일·연속 기록 일수는 어떤 시각 기준으로 계산되나요?</h4>
            <p>
              브라우저 로컬 시계가 틀어져 있어도 일관되게 계산되도록 로컬 서버 기준 시각(<code>serverNow</code>)의
              한국 표준시(<code>Asia/Seoul</code>, KST) 달력 일자만 기준으로 계산합니다. 재조회 실패 등으로{' '}
              <code>serverNow</code>가 확인되지 않으면 기기 시계로 폴백하지 않고 <strong>기준 시각 미확인</strong>으로
              표시하며, 기간 필터가 활성화된 동안에는 기간 밖 기록이 섞이지 않도록 목록과 백업을 보류합니다.{' '}
              <strong>전체 기간</strong>으로 전환한 경우에만 날짜 없이 <code>journal-undated.md</code> /{' '}
              <code>journal-undated.csv</code> 전체 백업을 내려받을 수 있습니다.
            </p>
          </article>
          <article className="journal-help-card">
            <h4>Q. Markdown·CSV 로컬 백업은 서버로 전송되나요? 엑셀 보안은 안전한가요?</h4>
            <p>
              내보내기는 현재 필터링된 기록을 브라우저 안에서만 파일로 생성해 다운로드하며 서버로 <code>POST</code>{' '}
              요청을 보내지 않습니다. CSV는 UTF-8 BOM을 포함하고, 선행 공백·줄바꿈(<code>\n</code>)·제어문자 뒤에{' '}
              <code>=</code>·<code>+</code>·<code>-</code>·<code>@</code>가 오거나 탭·CR·LF로 시작하는 셀 앞에{' '}
              <code>&apos;</code>를 붙여 수식 인젝션을 방어합니다.
            </p>
          </article>
          <article className="journal-help-card">
            <h4>Q. 선택 종목 맥락에서 KIS 잔고가 &apos;KIS 잔고 미확인&apos;으로 표시되는 이유는?</h4>
            <p>
              KIS 모의 잔고는 전체 페이지 조회가 완료되고 연결 상태가 정상일 때만 보유·미보유를 확정 표시합니다.
              미연결·부분 수신·오래된 상태에서는 0주나 미보유로 단정하지 않고 정직하게 <strong>KIS 잔고 미확인</strong>
              으로 안내합니다.
            </p>
          </article>
        </div>
      </div>
    </section>
  );
}
