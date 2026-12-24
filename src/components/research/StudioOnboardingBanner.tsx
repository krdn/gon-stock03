/**
 * 전략 스튜디오(`/strategies`) 상단 초보자 온보딩 가이드 배너 컴포넌트.
 * - "처음이신가요? 3단계 빠른 안내" 구조로 쉬운 전략 이동 CTA, 8개 탭 3묶음 지도(원클릭 이동), 안전 확인 안내를 제공한다.
 * - API 호출 0건(개요 탭 초기 로드 시 AI Alpha API 0호출 불변식 유지).
 */
import { Fragment } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, CheckCircle2, Compass, Lock, ShieldCheck, Sparkles } from 'lucide-react';
import type { StudioTabId } from './research-helpers';
import {
  STUDIO_TAB_GROUPS,
  buildEasyStrategiesHref,
} from './studio-onboarding';

/** `StudioOnboardingBanner` 컴포넌트 속성. */
export interface StudioOnboardingBannerProps {
  /** 접근성 `aria-controls` 연결용 패널 ID. */
  panelId: string;
  /** 현재 선택된 전략 환경(`demo` | `kis-paper`). */
  environment: 'demo' | 'kis-paper';
  /** 현재 활성화된 탭 ID. */
  activeTab: StudioTabId;
  /** 지도 내 탭 버튼 클릭 시 호출되는 탭 전환 핸들러. */
  onSelectTab: (tabId: StudioTabId) => void;
  /** "이해했어요 · 닫기" 버튼 클릭 시 호출되는 닫기 핸들러. */
  onDismiss: () => void;
}

/** 전략 스튜디오 상단 접기/펼치기 초보자 3단계 빠른 안내 패널. */
export function StudioOnboardingBanner({
  panelId,
  environment,
  activeTab,
  onSelectTab,
  onDismiss,
}: StudioOnboardingBannerProps) {
  const easyHref = buildEasyStrategiesHref(environment);

  return (
    <section
      id={panelId}
      className="sv2-onboarding-banner sv2-research-scope"
      role="region"
      aria-label="처음이신가요? 3단계 빠른 안내"
      data-testid="studio-onboarding-banner"
    >
      <div className="sv2-onboarding-head">
        <div className="sv2-onboarding-title-wrap">
          <span className="sv2-onboarding-eyebrow">
            <Compass size={14} aria-hidden="true" />
            초보자 빠른 안내 · 3단계
          </span>
          <h3>처음이신가요? 3단계 빠른 안내</h3>
          <p className="sv2-onboarding-lead">
            8개 연구실 탭이 복잡해 보인다면 아래 순서대로 가볍게 둘러보세요. 구경만 해도 실제 돈은 절대 나가지 않습니다.
          </p>
        </div>
        <button
          type="button"
          className="button secondary sv2-onboarding-dismiss-btn"
          data-testid="studio-onboarding-dismiss"
          onClick={onDismiss}
        >
          <CheckCircle2 size={15} aria-hidden="true" />
          이해했어요 · 닫기
        </button>
      </div>

      {/* 1단계: 바로 편하게 쓰기 추천 박스 */}
      <div className="sv2-onboarding-easy-box" data-testid="studio-onboarding-easy-box">
        <div className="sv2-onboarding-easy-copy">
          <span className="sv2-onboarding-step-pill">1단계 · 바로 편하게 쓰기 추천</span>
          <strong>전문 용어 없이 내 원금·ON/OFF·한국어 3줄 해설만 보시려면</strong>
          <p>
            신호등 상태와 원금 시뮬레이터로 전략을 쉽게 이해하고 모의 계좌에 안전하게 담아 볼 수 있습니다.
          </p>
        </div>
        <Link
          className="button primary sv2-onboarding-easy-cta"
          to={easyHref}
          data-testid="studio-onboarding-easy-cta"
        >
          <Sparkles size={15} aria-hidden="true" />
          쉬운 전략으로 이동
          <ArrowRight size={15} aria-hidden="true" />
        </Link>
      </div>

      {/* 2단계: 8개 탭 3묶음 한눈에 지도 + 원클릭 탭 이동 */}
      <div className="sv2-onboarding-map-section" data-testid="studio-onboarding-tab-map">
        <div className="sv2-onboarding-section-head">
          <span className="sv2-onboarding-step-pill">2단계 · 8개 탭 3묶음 한눈에 지도</span>
          <span className="sv2-onboarding-section-hint">아래 탭 이름을 누르면 해당 화면으로 바로 이동합니다.</span>
        </div>

        <div className="sv2-onboarding-groups">
          {STUDIO_TAB_GROUPS.map(group => (
            <div
              key={group.id}
              className={`sv2-onboarding-group group-${group.id}`}
              data-testid={`studio-onboarding-group-${group.id}`}
            >
              <div className="sv2-onboarding-group-head">
                <strong className="sv2-onboarding-group-badge">{group.stepBadge}</strong>
                <p className="sv2-onboarding-group-sub">{group.subtitle}</p>
              </div>
              <div className="sv2-onboarding-jump-list" role="group" aria-label={`${group.stepBadge} 바로 이동`}>
                {group.tabs.map((tabItem, idx) => {
                  const isActive = activeTab === tabItem.id;
                  return (
                    <Fragment key={tabItem.id}>
                      {group.showFlowArrows && idx > 0 && (
                        <span className="sv2-onboarding-flow-arrow" aria-hidden="true">
                          →
                        </span>
                      )}
                      <button
                        type="button"
                        className={`sv2-onboarding-jump-btn ${isActive ? 'is-active' : ''}`}
                        aria-pressed={isActive}
                        data-testid={`studio-onboarding-jump-${tabItem.id}`}
                        onClick={() => onSelectTab(tabItem.id)}
                      >
                        {tabItem.label}
                      </button>
                    </Fragment>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* 3단계: 안전 확인 안내 */}
      <div className="sv2-onboarding-safety" data-testid="studio-onboarding-safety">
        <span className="sv2-onboarding-safety-icon" aria-hidden="true">
          <ShieldCheck size={16} />
        </span>
        <div className="sv2-onboarding-safety-copy">
          <strong>
            <Lock size={13} aria-hidden="true" />
            3단계 · 안전 확인 안내
          </strong>
          <span>
            실거래 승격은 <code>paper_probation</code> 상한으로 영구 잠금되어 있으며, 구경·실험 탭(공장 5개 탭 · AI Alpha Lab)은 실제 주문 0건으로 안전합니다.
          </span>
        </div>
      </div>
    </section>
  );
}
