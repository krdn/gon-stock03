import { useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import { X } from 'lucide-react';
import { KRX_OPERATIONAL_YEARS } from '../../shared/krx-calendar';

const OPERATIONAL_YEARS_LABEL = `${KRX_OPERATIONAL_YEARS[0]}~${KRX_OPERATIONAL_YEARS[KRX_OPERATIONAL_YEARS.length - 1]}년`;

/** 매매 설정 사용방법 도움말 탭 식별자. */
export type TradingSettingsHelpTabId = 'start' | 'scopes' | 'policy' | 'security';

/** 4탭 WAI-ARIA 매매 설정 도움말 탭 목록. */
export const TRADING_SETTINGS_HELP_TABS: { id: TradingSettingsHelpTabId; label: string }[] = [
  { id: 'start', label: '처음부터 따라하기' },
  { id: 'scopes', label: '일반 한도·한정 실행·전략 계약 구분' },
  { id: 'policy', label: 'KRX 시간창·지정가·확정 일봉·복구 정책' },
  { id: 'security', label: '고정 파일 기동·보안 경계·FAQ' },
];

/**
 * `/settings/trading*` 모든 하위 뷰 상단에서 열고 닫는 4탭 WAI-ARIA 매매 설정 사용방법 도움말 패널.
 * 기본 접힘 상태로 배치되며, 키보드 화살표·Home·End 로빙 탭인덱스와 Escape 포커스 복귀를 지원한다.
 */
export function TradingSettingsHelpPanel({
  panelId,
  onClose,
}: {
  panelId: string;
  onClose: () => void;
}) {
  const [activeTab, setActiveTab] = useState<TradingSettingsHelpTabId>('start');
  const tabRefs = useRef<Partial<Record<TradingSettingsHelpTabId, HTMLButtonElement | null>>>({});

  function moveTab(nextIndex: number) {
    const normalized = (nextIndex + TRADING_SETTINGS_HELP_TABS.length) % TRADING_SETTINGS_HELP_TABS.length;
    const nextTab = TRADING_SETTINGS_HELP_TABS[normalized].id;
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
      moveTab(TRADING_SETTINGS_HELP_TABS.length - 1);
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
      className="ts-help"
      role="region"
      aria-label="매매 설정 사용방법 도움말"
      onKeyDown={handlePanelKeyDown}
    >
      <div className="ts-help-head">
        <div>
          <h3>매매 설정 사용방법</h3>
          <p className="ts-help-sub">
            공통 한도 조정부터 다음 한정 실행·전략 계약의 3단계 준비·비교·고정, KRX 시간창·확정 일봉 정책,
            별도 전용 원장 기동과 비밀값 0바이트 진단 백업 절차를 안내합니다.
          </p>
        </div>
        <button type="button" className="button secondary small-button" onClick={onClose}>
          <X size={14} aria-hidden="true" />
          닫기
        </button>
      </div>

      <div className="ts-help-tabs" role="tablist" aria-label="매매 설정 도움말 분류">
        {TRADING_SETTINGS_HELP_TABS.map((tab, index) => {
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
              className={'ts-help-tab' + (selected ? ' active' : '')}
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
        className="ts-help-body"
      >
        <ol className="ts-help-steps">
          <li>
            <span className="ts-help-step-no">1단계</span>
            <h4>실행 준비 건전성 HUD 및 일반 한도 확인</h4>
            <p>
              목차 허브에서 공통 한도·긴급정지 게이트, 일반 디스크 원장 여부, 저장 KIS 전략 호환 분포를 먼저
              점검합니다. 공통 수량·금액 한도를 바꾸면 기존 미고정 초안은 다시 저장해야 합니다.
            </p>
          </li>
          <li>
            <span className="ts-help-step-no">2단계</span>
            <h4>대상·기간 입력 및 실시간 사전 점검</h4>
            <p>
              <strong>다음 한정 실행</strong>은 실행일·주문 방식·종목·방향을, <strong>다음 전략 계약</strong>은
              지원되는 저장 KIS 전략과 시작·종료 시각(KST)을 입력합니다. 오른쪽(모바일 하단) 사전 점검에서 KRX
              달력·교집합 시간창·실효 상한을 확인하세요.
            </p>
          </li>
          <li>
            <span className="ts-help-step-no">3단계</span>
            <h4>한도·조건·정책 설정 후 초안 저장</h4>
            <p>
              수량·금액·매도 범위와 세부 정책(지정가 기준, 시세·신호 유효시간, 응답 대기)을 조정하고{' '}
              <strong>초안 저장 및 검토</strong>를 누릅니다. 초안 저장은 조건만 기록하며 주문을 전송하지 않습니다.
            </p>
          </li>
          <li>
            <span className="ts-help-step-no">4단계</span>
            <h4>비교표(Diff) 확인 · 고정 · 별도 서버 기동</h4>
            <p>
              검토 단계에서 이전 고정본 또는 기본 정책 대비 변경 항목을 대조한 뒤 <strong>다음 실행 고정</strong>으로
              전용 원장·JSON 파일을 생성합니다. 이후 별도 터미널·포트(<code>STOCK_PORT</code>)에서 watch·개발 서버 없이{' '}
              <code>npm start</code>로 실행하면 읽기 전용 원장으로 적용됩니다.
            </p>
          </li>
        </ol>
      </div>

      <div
        id={`${panelId}-panel-scopes`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-scopes`}
        tabIndex={activeTab === 'scopes' ? 0 : undefined}
        hidden={activeTab !== 'scopes'}
        className="ts-help-body"
      >
        <div className="ts-help-grid">
          <article className="ts-help-card">
            <h4>일반 주문·위험 (/general)</h4>
            <p>
              <strong>저장 즉시 적용</strong>되는 공통 안전장치입니다. 수동 주문당 수량 상한(KIS 모의)과 1회 주문
              한도·종목별 최대 투자금·공통 손실 한도(DEMO·KIS 공통)를 설정합니다. 1회 주문 한도가 종목별 최대 투자금보다
              크면 매수 시 종목별 최대 투자금이 더 낮은 상한으로 작동해 1회 주문 한도 전액을 쓸 수 없습니다.
            </p>
          </article>
          <article className="ts-help-card">
            <h4>다음 한정 실행 (/once/1~3)</h4>
            <p>
              특정 거래일·단일 종목·단일 주문(1회 승인)의 전용 승인 파일(<code>approval-*.json</code>)을 준비합니다.
              실제 적용 상한은 공통 한도와 승인 한도의 최솟값(<code>Math.min</code>)이며, 잔량 취소 API 1회 허용은
              기존 두 종목·지정가 현재가 매수·20만원 이내·미체결 차단 조건을 모두 만족해야 열립니다.
            </p>
          </article>
          <article className="ts-help-card">
            <h4>다음 전략 계약 (/strategy/1~3)</h4>
            <p>
              저장된 KIS 모의 전략의 특정 <code>revision</code>과 실행 기간·시도 횟수·합산 한도·매도 범위를 전용 계약
              파일(<code>strategy-*.json</code>)로 고정합니다. 실시간 기본 SMA(장기 100 이하)와 확정 일봉 10종(선택
              샹들리에)만 지원하며 다종목·변동성 돌파·변동성 패리티는 차단됩니다.
            </p>
          </article>
          <article className="ts-help-card">
            <h4>전용 실행 원장 읽기 전용 (active)</h4>
            <p>
              고정 파일로 별도 서버를 시작하면 매매 설정 화면이 <strong>읽기 전용</strong>으로 전환되어 현재 실행 중인
              조건과 누적 사용량(시도·금액)만 표시합니다. 다음 회차 준비를 위해 JSON을 복사해 일반 앱의 1단계에서
              가져올 수 있습니다.
            </p>
          </article>
        </div>
      </div>

      <div
        id={`${panelId}-panel-policy`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-policy`}
        tabIndex={activeTab === 'policy' ? 0 : undefined}
        hidden={activeTab !== 'policy'}
        className="ts-help-body"
      >
        <div className="ts-help-grid">
          <article className="ts-help-card">
            <h4>KRX 정규장 교집합 · 달력 스냅샷</h4>
            <p>
              실제 주문 가능 시간은 설정한 실행 시간창과 KRX 공식 정규장(평상시 09:00~15:30, 연초 개장일·수능일 등 특별
              공지 시 해당 공지 시간)의 <strong>교집합</strong>입니다. 내장 공휴일 스냅샷은 {OPERATIONAL_YEARS_LABEL}{' '}
              기준이며, 그 외 연도는 차단하지 않고 <strong>달력 스냅샷 미확인</strong>으로 표기하므로 휴장일을 직접
              확인하세요.
            </p>
          </article>
          <article className="ts-help-card">
            <h4>지정가 4종 · 승인 소진 시점</h4>
            <p>
              지정가는 현재가 일치(<code>current</code>), 상한 지정 현재가(<code>cappedCurrent</code>, 매수 전용),
              계약 고정 단가(<code>fixed</code>), 당일 하한가 일치(<code>lower</code>) 4종을 지원합니다. 승인 소진을{' '}
              <strong>사전검사 통과 후</strong>로 두면 미전송 실패 수정 후 재시도할 수 있습니다.
            </p>
          </article>
          <article className="ts-help-card">
            <h4>확정 일봉 기반 KIS 전략 복사 원칙</h4>
            <p>
              확정 일봉 전략은 고정 시점의 검증 완료 일봉을 전용 원장에 복사해 세션 직전 개장일 봉과 일치할 때 당일
              1회 집행합니다. 고정 이후 추가 수집한 일봉은 기존 전용 원장에 자동 반영되지 않으므로{' '}
              <Link to="/data">데이터 상태(/data)</Link>에서 사전에 일봉과 마스터를 확인하세요.
            </p>
          </article>
          <article className="ts-help-card">
            <h4>시세·신호·재연결·응답 불명 복구</h4>
            <p>
              시세 유효시간과 원 신호 유효시간을 넘긴 주문은 거절됩니다. 실시간 시세 재연결이 발생하면 REST 계좌 대조와
              전략 재시작이 필요하며, 응답 불명 주문은 <Link to="/paper">모의 주문 원장</Link>에서 대조 후{' '}
              <Link to="/risk">위험관리</Link>에서 상태를 확인하세요.
            </p>
          </article>
        </div>
      </div>

      <div
        id={`${panelId}-panel-security`}
        role="tabpanel"
        aria-labelledby={`${panelId}-tab-security`}
        tabIndex={activeTab === 'security' ? 0 : undefined}
        hidden={activeTab !== 'security'}
        className="ts-help-body"
      >
        <div className="ts-help-faq">
          <article className="ts-help-card">
            <h4>Q. &ldquo;다음 실행 고정&rdquo;을 누르면 바로 주문이 나가거나 서버가 재시작되나요?</h4>
            <p>
              아니요. 고정은 일반 디스크 원장 폴더 아래 <code>trading-runs/</code>에 전용 JSON·SQLite 파일만 생성할 뿐,
              브라우저에서 서버를 기동하거나 KIS 주문을 전송하지 않습니다.
            </p>
          </article>
          <article className="ts-help-card">
            <h4>Q. 왜 종목 거래정지·KRX 마스터·일봉 커버리지가 &ldquo;미확인&rdquo;으로 표시되나요?</h4>
            <p>
              이 화면은 추가 API 요청 0건 원칙을 지키기 위해 <code>/api/data/master</code>나 <code>/api/data/daily</code>를
              호출하지 않습니다. 대신 해당 항목을 준비 완료 집계에서 제외하고 <Link to="/data">데이터 상태(/data)</Link>
              에서 직접 확인하도록 연결합니다.
            </p>
          </article>
          <article className="ts-help-card">
            <h4>Q. 고정 파일 기동 명령과 로컬 진단 백업에 비밀값이 포함되나요?</h4>
            <p>
              아니요. 기동 명령은 기본 일반 원장(<code>.local/workspace.sqlite</code>) 폴더 기준 <code>.local/</code>{' '}
              예시 경로와 Infisical(<code>dev /kis</code>) 주입 플레이스홀더로 별도 터미널·포트(<code>STOCK_PORT</code>)에서
              watch·개발 서버 없이 <code>npm start</code>를 실행하도록 안내합니다(전략 계약 실행 시{' '}
              <code>KIS_WS_APPROVAL_KEY</code> 등 실시간 접속키 환경 별도 필요). 로컬 진단 JSON 다운로드와 Markdown 복사는
              화이트리스트 표시 필드만 브라우저 내부에서 직렬화합니다(비밀값·토큰·계좌번호·주문번호 <strong>0바이트</strong>,
              서버 쓰기 0건). 서버 기준 시각이 없으면 파일명에 <code>undated</code>를 사용합니다.
            </p>
          </article>
          <article className="ts-help-card">
            <h4>Q. 일반 한도를 수정했더니 3단계에서 고정이 막혔어요.</h4>
            <p>
              초안 저장 당시 스냅샷한 공통 한도(<code>limits</code>)와 현재 한도가 달라지면(<code>limitsChanged</code>)
              의도치 않은 상한 확대를 막기 위해 고정이 차단됩니다. 2단계(<strong>한도·조건</strong>)에서 초안을 다시
              저장한 뒤 3단계에서 고정하세요.
            </p>
          </article>
        </div>
      </div>
    </section>
  );
}
