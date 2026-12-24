/**
 * 전략 스튜디오(`/strategies`) 8개 탭 패널 상단 1줄 쉬운 한국어 역할 안내 바.
 * - "이 탭은 무엇을 하는 곳인가요?" 1줄 일상 한국어 비유, 안전 배지, 권장 수준 배지를 간결하게 표시한다.
 * - `AI Alpha Lab` 탭 내부의 기존 1분 가이드·용어 사전과 중복되지 않도록 상단 역할 요약에만 집중한다.
 */
import { Info } from 'lucide-react';
import { Badge } from '../ui';
import type { StudioTabId } from './research-helpers';
import { getStudioTabGuide } from './studio-onboarding';

/** `StudioTabGuideStrip` 컴포넌트 속성. */
export interface StudioTabGuideStripProps {
  /** 현재 활성화된 탭 식별자. */
  tabId: StudioTabId;
}

/** 권장 수준에 따른 배지 톤 매핑. */
function recommendationBadgeTone(recommendation: 'daily' | 'observe' | 'advanced'): string {
  if (recommendation === 'daily') return 'teal';
  if (recommendation === 'observe') return 'neutral';
  return 'neutral';
}

/** 각 탭 패널 최상단에 노출되는 1줄 쉬운 한국어 역할 안내 스트립. */
export function StudioTabGuideStrip({ tabId }: StudioTabGuideStripProps) {
  const guide = getStudioTabGuide(tabId);
  const safetyTone = guide.safetyKind === 'read-only' ? 'teal' : 'amber';

  return (
    <div
      className="sv2-tab-guide-strip sv2-research-scope"
      role="note"
      aria-label={`${guide.title} 탭 역할 안내`}
      data-testid={`studio-tab-guide-${tabId}`}
    >
      <div className="sv2-tab-guide-text">
        <span className="sv2-tab-guide-q">
          <Info size={14} aria-hidden="true" />
          이 탭은 무엇을 하는 곳인가요?
        </span>
        <span className="sv2-tab-guide-analogy">{guide.analogy}</span>
      </div>
      <div className="sv2-tab-guide-badges">
        <Badge tone={safetyTone}>{guide.safetyLabel}</Badge>
        <Badge tone={recommendationBadgeTone(guide.recommendation)}>
          {guide.recommendationLabel}
        </Badge>
      </div>
    </div>
  );
}
