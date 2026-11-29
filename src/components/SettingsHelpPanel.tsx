import { useRef, useState, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';

/** 연결·설정 사용방법 도움말 탭 식별자. */
export type SettingsHelpTabId = 'start' | 'infisical' | 'recovery' | 'metrics';

/** 4탭 WAI-ARIA 연결·설정 도움말 탭 목록. */
export const SETTINGS_HELP_TABS: { id: SettingsHelpTabId; label: string }[] = [
  { id: 'start', label: '처음부터 따라하기' },
  { id: 'infisical', label: 'Infisical 자동 주입·보안 경계·실행 명령' },
  { id: 'recovery', label: '3단계 상태·9종 오류 복구·신선도 시계' },
  { id: 'metrics', label: '평가 수식·실시간·진단 백업·FAQ' },
];

/**
 * `/settings` 상단에서 열고 닫는 4탭 WAI-ARIA 연결·설정 사용방법 도움말 패널.
 * 모의 키 확인·잔고 조회 절차, Infisical 자동 주입과 보안 경계, 3단계 상태·9종 오류 복구·serverNow 시계,
 * 평가 수식·실시간 주문 게이트·비밀값 0바이트 로컬 진단 백업과 FAQ를 안내한다.
 */
export function SettingsHelpPanel({
  panelId,
  onClose,
}: {
  panelId: string;
  onClose: () => void;
}) {
  const [activeTab, setActiveTab] = useState<SettingsHelpTabId>('start');
  const tabRefs = useRef<Partial<Record<SettingsHelpTabId, HTMLButtonElement | null>>>({});

  function moveTab(nextIndex: number) {
    const normalized = (nextIndex + SETTINGS_HELP_TABS.length) % SETTINGS_HELP_TABS.length;
    const nextTab = SETTINGS_HELP_TABS[normalized].id;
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
      moveTab(SETTINGS_HELP_TABS.length - 1);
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
      className="settings-help"
      role="region"
      aria-label="연결·설정 사용방법 도움말"
      onKeyDown={handlePanelKeyDown}
    >
      <div className="settings-help-head">
        <div>
          <h3>연결·설정 사용방법</h3>
          <p className="settings-help-sub">
            KIS 모의 계좌 키 주입 확인부터 잔고 조회, 4카드 연결 건전성 HUD, 보유종목 탐색기, 최근 KIS 연결 이력 및
            비밀값 0바이트 로컬 진단 백업 절차를 정리했습니다.
          </p>
        </div>
        <button type="button" className="button secondary small-button" onClick={onClose}>
          <X size={14} aria-hidden="true" />
          닫기
        </button>
      </div>

      <div className="settings-help-tabs" role="tablist" aria-label="연결·설정 도움말 분류">
        {SETTINGS_HELP_TABS.map((tab, index) => {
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
              className={'settings-help-tab' + (selected ? ' active' : '')}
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
        className="settings-help-body"
      >
        <ol className="settings-help-steps">
          <li>
            <span className="settings-help-step-no">1단계</span>
            <h4>서버 키·계좌 설정 주입 확인</h4>
            <p>
              상단 <strong>연결 점검</strong>의 <strong>서버 키·계좌 설정</strong>이 <strong>필수 값 있음</strong>인지
              먼저 확인합니다. 누락이나 형식 오류가 있으면 <strong>연결 설정 방법</strong>을 펼쳐 안내된 항목만
              Infisical <code>dev /kis</code>에 등록하고 서버를 다시 실행합니다.
            </p>
          </li>
          <li>
            <span className="settings-help-step-no">2단계</span>
            <h4>KIS 모의 잔고 조회 실행</h4>
            <p>
              <strong>KIS 모의 잔고 조회</strong>를 누르면 서버가 모의 OAuth 토큰을 발급·갱신하고 전체 페이지 잔고를
              순차 확인합니다. <strong>로컬 서버 상태 새로고침</strong>은 외부 KIS 호출 없이 로컬 상태만 다시 읽습니다.
            </p>
          </li>
          <li>
            <span className="settings-help-step-no">3단계</span>
            <h4>4카드 건전성 HUD·보유종목 점검</h4>
            <p>
              <code>#settings-hud</code>에서 토큰 잔여 유효시간, 잔고 60초 신선도, 실시간 WebSocket 주문 게이트,
              공통 긴급정지·불명 건수를 확인하고 <code>#settings-balance</code>에서 자산 배분과 보유종목 수익률·주문잠금
              수량을 탐색합니다.
            </p>
          </li>
          <li>
            <span className="settings-help-step-no">4단계</span>
            <h4>주문·포트폴리오·실시간 연계</h4>
            <p>
              잔고 확인 후 보유종목의 <strong>모의 매매 ↗</strong> 링크로 <code>/paper</code> 주문·실시간 대조로 바로
              이동하거나, <strong>포트폴리오 상세 ↗</strong>·<strong>매매 설정</strong>·<strong>위험관리</strong>에서
              공통 한도와 전략 계약을 점검합니다.
            </p>
          </li>
        </ol>
      </div>

      <div
        id={`${panelId}-panel-infisical`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-infisical`}
        tabIndex={activeTab === 'infisical' ? 0 : undefined}
        hidden={activeTab !== 'infisical'}
        className="settings-help-body"
      >
        <div className="settings-help-grid">
          <article className="settings-help-card">
            <h4>Infisical 자동 주입 우선순위</h4>
            <p>
              <code>npm run dev</code>는 기동 시 1) 현재 셸 환경변수(4개 모두 존재 시) → 2) Machine Identity
              Universal Auth(<code>.secrets/infisical-dev.json</code> 또는 <code>INFISICAL_CLIENT_*</code>) → 3)
              <code>infisical</code> CLI 순으로 <code>dev /kis</code> 비밀을 조회합니다. 일부라도 누락·충돌하면 부분
              주입하지 않고 로컬 데모 모드로 안전 시작합니다.
            </p>
          </article>
          <article className="settings-help-card">
            <h4>서버 메모리 주입 · 브라우저 비노출 경계</h4>
            <p>
              Infisical 단기 Access Token은 런처(<code>npm run dev</code>)가 메모리에서만 소비해 <code>dev /kis</code>{' '}
              비밀을 조회한 뒤 폐기합니다. API 자식 프로세스(<code>server/index.ts</code>)에는 <code>INFISICAL_*</code>{' '}
              변수를 모두 제거한 상태에서 조회된 KIS 4개 설정(및 선택 OpenDART 키)만 전달하며, Vite 웹 프로세스에서는{' '}
              <code>KIS_*</code>·<code>INFISICAL_*</code>·<code>OPENDART_*</code> 변수를 모두 제거하고{' '}
              <code>.secrets/**</code>·<code>.local/**</code> 경로는 개발 서버 HTTP 403으로 차단합니다.
            </p>
          </article>
          <article className="settings-help-card">
            <h4>실행 명령별 주입 범위</h4>
            <p>
              일반 개발은 <code>npm run dev</code>로 자동 주입(선택 공시 키 <code>dev /stock</code> 포함)합니다. 실시간
              WebSocket 접속키 발급이 필요하면 <code>infisical secrets-manager run --env dev --path /kis -- npm run dev:realtime</code>
              처럼 명시 실행하며, 키 변경 시에는 서버를 재시작해야 반영됩니다.
            </p>
          </article>
          <article className="settings-help-card">
            <h4>모의 전용(VTS) 고정 원칙</h4>
            <p>
              이 화면은 <code>openapivts.koreainvestment.com</code> 모의 계좌만 조회합니다. 실전 계좌 전환이나
              브라우저 내 키 입력 폼은 제공하지 않으며, 로컬 DEMO 합성 잔고와 완전히 분리됩니다.
            </p>
          </article>
        </div>
      </div>

      <div
        id={`${panelId}-panel-recovery`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-recovery`}
        tabIndex={activeTab === 'recovery' ? 0 : undefined}
        hidden={activeTab !== 'recovery'}
        className="settings-help-body"
      >
        <div className="settings-help-grid">
          <article className="settings-help-card">
            <h4>3단계 상태 분리 (키 · 인증 · 잔고)</h4>
            <p>
              <strong>서버 키·계좌 설정</strong>(존재·형식 검사, 출처 미확인), <strong>KIS 인증</strong>(OAuth 토큰
              발급·재확인 기한), <strong>잔고 조회</strong>(전체 페이지 응답 완료 여부)를 독립 판정합니다. 키가 있어도
              토큰 발급 전에는 미확인이며, 토큰 발급이 전체 잔고 성공을 뜻하지 않습니다.
            </p>
          </article>
          <article className="settings-help-card">
            <h4>9종 오류 코드별 복구 조치</h4>
            <p>
              <code>missing</code>(누락 키 등록 후 재실행), <code>invalid</code>(공백·8자리 계좌·2자리 상품코드 점검),{' '}
              <code>expired</code>(대기 후 재조회로 토큰 갱신), <code>permission</code>(모의 API 신청·권한 확인),{' '}
              <code>rate-limit</code>(1분 발급 대기), <code>network</code>(모의 서버 연결 점검), <code>upstream</code>
              (KIS 점검 확인), <code>contract</code>(전체 페이지 응답 계약 점검), <code>rejected</code>(모의 계좌·이용
              시간 확인).
            </p>
          </article>
          <article className="settings-help-card">
            <h4>serverNow 단조 시계 · 3종 신선도 창</h4>
            <p>
              모든 경과·만료 판정은 기기 시계가 아닌 서버 기준 시각(<code>serverNow</code>)만 사용합니다. 잔고는 최종
              전체 성공 후 <strong>60초 유효</strong>, 실시간 시세는 기본 <strong>5초(quoteSeconds)</strong>, 토큰
              재확인 기한은 발급 유효기간에서 60초 여유를 뺀 시각입니다.
            </p>
          </article>
          <article className="settings-help-card">
            <h4>기준 시각 미확인·역전 시 정직한 폴백</h4>
            <p>
              서버 기준 시각이 없거나(<code>NaN</code>) 관측 시각보다 과거로 역전되면 기기 시계로 추측하지 않고{' '}
              <strong>기준 시각 미확인</strong>·<strong>신선도 미확인</strong>·<strong>경과 미확인</strong>으로 표기하며,
              실시간 주문 게이트는 절대 허용으로 오표시하지 않습니다.
            </p>
          </article>
        </div>
      </div>

      <div
        id={`${panelId}-panel-metrics`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-metrics`}
        tabIndex={activeTab === 'metrics' ? 0 : undefined}
        hidden={activeTab !== 'metrics'}
        className="settings-help-body"
      >
        <div className="settings-help-faq">
          <article className="settings-help-card">
            <h4>Q. 화면 산출 총평가자산과 KIS 총평가액 (참고)은 왜 다를 수 있나요?</h4>
            <p>
              <strong>총 평가자산</strong>은 <code>예수금 + Σ(보유수량 × 현재가)</code>로 화면이 직접 합산하며, 보유종목
              중 하나라도 현재가가 없으면 <strong>평가 불가</strong>로 표시합니다. <strong>KIS 총평가액 (참고)</strong>은
              API가 돌려준 참고 합계이며, 배분 영역에서 두 값의 차이를 함께 비교합니다.
            </p>
          </article>
          <article className="settings-help-card">
            <h4>Q. 수익률·매입금액·비중·주문잠금 수량은 어떻게 계산하나요?</h4>
            <p>
              <strong>매입금액</strong>은 <code>보유수량 × 평균매입가</code>, <strong>수익률</strong>은 평균매입가가
              양수이고 현재가가 유효할 때 <code>(현재가 - 평균매입가) / 평균매입가 × 100</code>(소수 2자리,{' '}
              <code>-0.00%</code> 방지 정규화)으로 산출합니다. <strong>비중</strong>은 전체 종목이 평가 가능할 때만
              계산하며, <code>보유수량 &gt; 주문가능수량</code>이면 차이를 <strong>주문잠금 N주</strong> 배지로
              표시합니다.
            </p>
          </article>
          <article className="settings-help-card">
            <h4>Q. 실시간 주문 게이트는 어떤 조건에서 허용되나요?</h4>
            <p>
              로컬 서버가 연결돼 있고 <code>serverNow</code>가 유효하며 <code>realtime.fresh</code>가 참이고 시세
              경과가 <code>0 ~ quoteSeconds초</code> 범위 안이면서 <code>ordersAllowed</code>가 참일 때만{' '}
              <strong>실시간 주문 허용</strong>으로 표시합니다. 하나라도 어긋나면 <strong>실시간 주문 차단</strong> 또는{' '}
              <strong>신선도 미확인</strong>으로 표시합니다.
            </p>
          </article>
          <article className="settings-help-card">
            <h4>Q. 진단 JSON·보유종목 CSV·Markdown 요약 복사에 비밀값이 들어가나요?</h4>
            <p>
              아니요. 모든 내보내기는 브라우저 내부에서 명시적 표시 필드 화이트리스트만 직렬화하며 서버 쓰기 요청은
              0건입니다. API 키·시크릿·계좌번호·토큰은 <strong>0바이트</strong>도 포함하지 않으며, CSV는 UTF-8 BOM과
              선행 수식 문자(<code>=</code>·<code>+</code>·<code>-</code>·<code>@</code>·탭·개행) 앞{' '}
              <code>&apos;</code> 이스케이프 및 소수점 평균매입가 원형을 유지합니다. 서버 기준 시각이 없으면 기기
              날짜 대신 <code>undated</code> 파일명을 사용합니다.
            </p>
          </article>
        </div>
      </div>
    </section>
  );
}
