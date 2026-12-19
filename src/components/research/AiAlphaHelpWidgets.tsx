/**
 * AI Alpha Lab 초보자용 1분 사용 가이드·구역별 인라인 도움말(`?`)·쉬운 용어 사전 컴포넌트.
 *
 * - 모든 토글 버튼은 키보드 접근성(`type="button"`, `aria-expanded`, `aria-controls`)을 준수한다.
 * - 자동 매매 미실행(`Shadow 관찰 전용 · 주문 0건`) 안전 고지를 최상단 가이드에 명확히 안내한다.
 */
import { useState } from 'react';
import { BookOpen, ChevronDown, ChevronUp, Compass, HelpCircle, ShieldCheck } from 'lucide-react';
import { Badge, Panel } from '../ui';

export interface GlossaryItem {
  readonly term: string;
  readonly shortLabel: string;
  readonly description: string;
}

/** 초보자용 쉬운 용어 사전 항목 (10종 필수 용어 포함). */
export const AI_ALPHA_GLOSSARY_ITEMS: readonly GlossaryItem[] = [
  {
    term: 'Shadow 전용',
    shortLabel: '관찰만 하고 실제 주문 0건',
    description:
      'AI 모델이 내린 판단과 추천 비중을 화면에 기록·검증하기만 하며, 실계좌·모의계좌 자동 매매 주문 경로와는 완전히 차단된 상태입니다.',
  },
  {
    term: 'Holdout 봉인',
    shortLabel: '마지막 시험지를 봉인해 두는 장치',
    description:
      '모델 개발·튜닝 과정에서 최근 기간(292거래일) 데이터를 절대 열어보지 않고 잠가 두어, 우연한 과적합을 막고 최종 검증의 공정성을 지킵니다.',
  },
  {
    term: 'Gate 1A-1D',
    shortLabel: '4단계 과학적 통과 관문',
    description:
      '과거 분할 검증(WFO)·다경로 교차검증(CPCV)·2× 비용 스트레스·유동성 제약을 모두 통과해야만 다음 단계(봉인 Holdout 1회 평가)로 넘어가도록 막는 안전 기준입니다.',
  },
  {
    term: 'DSR',
    shortLabel: '우연 보정 샤프비율 (Deflated Sharpe Ratio)',
    description:
      '여러 전략을 수십 번 시험하다 보면 운 좋게 높은 점수가 나올 수 있는데, 그 "시행 횟수 착시"를 깎아낸 뒤에도 진짜 실력이 남는지(0~1, 높을수록 신뢰) 판정합니다.',
  },
  {
    term: 'ICIR',
    shortLabel: '예측력의 꾸준함 점수',
    description:
      'AI가 "오를 종목"을 맞히는 정확도(Rank IC)의 평균을 흔들림(표준편차)으로 나눈 값입니다. 높을수록 반짝 행운이 아니라 여러 날에 걸쳐 꾸준히 맞혔다는 뜻입니다.',
  },
  {
    term: 'Sharpe / MDD',
    shortLabel: '위험 대비 수익(Sharpe) · 최대 낙폭(MDD)',
    description:
      'Sharpe는 감수한 변동성 대비 얼마나 효율적으로 벌었는지(높을수록 우수), MDD는 고점 대비 최악의 하락 폭이 얼마였는지(0%에 가까울수록 방어 우수) 보여줍니다.',
  },
  {
    term: '1× vs 2× 비용 스트레스',
    shortLabel: '현실 수수료 vs 2배 가혹한 비용 시험',
    description:
      '1×는 실제 예상 수수료·세금·슬리피지 기준이며, 2×는 매매 비용이 2배로 불리해진 악조건에서도 AI가 벤치마크를 이기는지 점검하는 내구성 테스트입니다.',
  },
  {
    term: '5일 트랜치',
    shortLabel: '5영업일로 나눠서 요일 운 제거',
    description:
      '한 번에 특정 요일(예: 월요일)에만 전액 리밸런싱하면 요일 운에 따라 수익률이 크게 갈립니다. 자금을 5개 몫으로 나눠 매일 1/5씩 부드럽게 갈아타 요일 편차(0%p)를 줄입니다.',
  },
  {
    term: 'No-Trade Buffer (bp)',
    shortLabel: '작은 점수 차이는 매매 생략(비용 절감)',
    description:
      '1bp = 0.01%입니다. 예컨대 100bp(1.0%) 버퍼가 걸려 있으면, 종목 교체 기대 이득이 거래 비용 완충 구간보다 작을 때 억지로 매매하지 않고 기존 포지션·현금을 유지합니다.',
  },
  {
    term: '메타 승률(metaWinProb)',
    shortLabel: '2차 검수 모델이 추정한 성공 확률',
    description:
      '1차 알파 스코어가 높은 종목이라도 시장 상황에 따라 실패할 수 있습니다. 보조 모델이 "이번 신호가 실제로 수익으로 이어질 확률(0~100%)"을 한 번 더 추정해 비중 조절에 참고합니다.',
  },
];

/**
 * 상단 접기/펼치기 지원 "처음 보시나요? 1분 사용 가이드".
 * - 이 탭의 목적, 4개 구역 읽는 순서, 자동 매매 미실행(Shadow 관찰 전용·주문 0건)을 명확히 안내한다.
 */
export function AiAlphaQuickGuide() {
  const [expanded, setExpanded] = useState(false);

  return (
    <section
      className="sv2-aialpha-guide"
      aria-label="AI Alpha Lab 1분 사용 가이드"
      data-testid="ai-alpha-quick-guide"
    >
      <div className="sv2-aialpha-guide-head">
        <div className="sv2-aialpha-guide-title-row">
          <Compass size={16} aria-hidden="true" className="sv2-aialpha-guide-icon" />
          <strong>처음 보시나요? 1분 사용 가이드</strong>
          <Badge tone="teal">Shadow 관찰 전용 · 주문 0건</Badge>
        </div>
        <button
          type="button"
          className="button secondary sv2-btn-sm sv2-aialpha-toggle-btn"
          aria-expanded={expanded}
          aria-controls={expanded ? 'ai-alpha-quick-guide-body' : undefined}
          onClick={() => setExpanded(prev => !prev)}
          data-testid="ai-alpha-quick-guide-toggle"
        >
          {expanded ? (
            <>
              가이드 접기
              <ChevronUp size={14} aria-hidden="true" />
            </>
          ) : (
            <>
              1분 가이드 펼치기
              <ChevronDown size={14} aria-hidden="true" />
            </>
          )}
        </button>
      </div>

      {!expanded && (
        <p className="sv2-aialpha-guide-teaser">
          이 탭은 AI 모델의 과거 검증 성적과 장후 추천 종목을 <strong>자동 매매 없이 관찰(주문 0건)</strong>하는
          진단 화면입니다. 순서대로 ① 안전 관문 → ② AI vs 인간 승부 → ③ 오늘의 추천·시장 날씨 → ④ 10구간 과거 검증을
          살펴보세요.
        </p>
      )}

      {expanded && (
        <div
          id="ai-alpha-quick-guide-body"
          className="sv2-aialpha-guide-body"
          data-testid="ai-alpha-quick-guide-body"
        >
          <div className="sv2-aialpha-guide-safety" role="note">
            <ShieldCheck size={16} aria-hidden="true" />
            <div>
              <strong>지금 자동 매매가 실행되나요? → 아니오, Shadow 관찰 전용(주문 0건)입니다.</strong>
              <p>
                이 화면은 읽기 전용 조회 API만 호출하며, 실계좌·모의계좌 자동 발주나 전략 승격 기능과 연결되어 있지
                않습니다.
              </p>
            </div>
          </div>

          <div className="sv2-aialpha-guide-purpose">
            <strong>이 탭의 목적</strong>
            <p>
              AI 알파 모델이 과거 동일 시장 테이프에서 인간 전략·코스피200(KODEX 200) 대비 진짜 우위가 있는지,
              2배 비용 악조건에서도 버티는지 확인하고 오늘 장후 기준 추천 포트폴리오를 투명하게 점검합니다.
            </p>
          </div>

          <ol className="sv2-aialpha-guide-steps">
            <li>
              <strong>① 안전·승격 관문 (3중 진실 게이트)</strong>
              <span>과적합 방지(Gate 1), 봉인 Holdout 격리(Gate 2), 장후 전진검증(Gate 3) 상태를 먼저 확인합니다.</span>
            </li>
            <li>
              <strong>② AI vs 인간 정면 승부</strong>
              <span>
                우측 상단 <code>1× 기본</code> ↔ <code>2× 스트레스</code> 버튼으로 비용을 2배로 올려도 수익률·MDD·샤프비율과
                5요일 편차가 안정적인지 비교합니다.
              </span>
            </li>
            <li>
              <strong>③ 오늘의 추천·시장 날씨</strong>
              <span>
                시장 국면(레짐) 날씨와 주식·현금 배분, 상위 추천 종목의 목표 비중(종목당 상한 12%)을 확인합니다.
              </span>
            </li>
            <li>
              <strong>④ 10구간 과거 검증 (아티팩트·WFO)</strong>
              <span>
                한 구간만 운 좋게 이긴 게 아니라 여러 과거 구간에서 꾸준히 수익을 냈는지 막대 차트와 세부 표로 점검합니다.
              </span>
            </li>
          </ol>
        </div>
      )}
    </section>
  );
}

/**
 * 각 패널 헤더·구역용 인라인 도움말(`?` 토글 버튼 + 접기식 초보자 설명).
 */
export function InlineHelpToggle({
  id,
  label,
  summary,
  detail,
  testId,
}: {
  readonly id: string;
  readonly label: string;
  readonly summary: string;
  readonly detail: string;
  readonly testId?: string;
}) {
  const [open, setOpen] = useState(false);

  return (
    <div className="sv2-aialpha-inline-help" data-testid={testId}>
      <div className="sv2-aialpha-inline-help-bar">
        <p className="sv2-aialpha-panel-subtitle">{summary}</p>
        <button
          type="button"
          className="sv2-aialpha-help-btn"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          aria-label={`${label} 도움말 ${open ? '접기' : '열기'}`}
          onClick={() => setOpen(prev => !prev)}
          data-testid={testId ? `${testId}-btn` : undefined}
        >
          <HelpCircle size={14} aria-hidden="true" />
          <span>{open ? '설명 닫기' : '이 구역 보는 법 ?'}</span>
        </button>
      </div>
      {open && (
        <div id={id} className="sv2-aialpha-help-popover" role="region" aria-label={`${label} 상세 도움말`}>
          {detail}
        </div>
      )}
    </div>
  );
}

/**
 * 오늘의 스코어 패널 전용 안내: 상위 순위 종목의 목표 비중이 `0%`인 이유를 초보자 언어로 설명한다.
 */
export function ZeroWeightReasonNotice({ zeroWeightRankedCount }: { readonly zeroWeightRankedCount: number }) {
  return (
    <div className="sv2-aialpha-zero-note" role="note" data-testid="ai-alpha-zero-weight-guide">
      <HelpCircle size={15} aria-hidden="true" className="sv2-aialpha-zero-icon" />
      <div>
        <strong>
          왜 상위 순위 종목의 목표 비중이 0%로 나올 수 있나요?
          {zeroWeightRankedCount > 0 ? ` (현재 ${zeroWeightRankedCount}개 종목 해당)` : ''}
        </strong>
        <p>
          스코어 순위가 높더라도 <strong>최소 거래대금 유동성 필터</strong>를 통과하지 못했거나,{' '}
          <strong>100bp No-Trade Buffer</strong>(기대 초과수익이 교체 비용 완충 구간보다 작아 불필요한 매매를 억제하는
          규칙)에 걸리면 AI가 억지로 매수하지 않고 목표 비중을 <code>0%</code>로 유지합니다.
        </p>
      </div>
    </div>
  );
}

/**
 * 하단 접기식 "쉬운 용어 사전" 패널 (10종 핵심 퀀트/AI 용어 설명).
 */
export function AiAlphaGlossary() {
  const [expanded, setExpanded] = useState(false);

  return (
    <Panel
      eyebrow="BEGINNER GLOSSARY"
      title="쉬운 용어 사전"
      action={
        <button
          type="button"
          className="button secondary sv2-btn-sm sv2-aialpha-toggle-btn"
          aria-expanded={expanded}
          aria-controls={expanded ? 'ai-alpha-glossary-body' : undefined}
          onClick={() => setExpanded(prev => !prev)}
          data-testid="ai-alpha-glossary-toggle"
        >
          <BookOpen size={14} aria-hidden="true" />
          {expanded ? '용어 사전 접기' : `용어 ${AI_ALPHA_GLOSSARY_ITEMS.length}개 펼쳐보기`}
          {expanded ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
        </button>
      }
    >
      <div data-testid="ai-alpha-glossary">
        {!expanded ? (
          <p className="sv2-aialpha-panel-subtitle">
            Shadow 전용, Holdout 봉인, Gate 1A-1D, DSR, ICIR, Sharpe/MDD, 1×/2× 스트레스, 5일 트랜치, No-Trade Buffer,
            메타 승률(metaWinProb) 등 낯선 용어를 일상 한국어로 풀어서 볼 수 있습니다.
          </p>
        ) : (
          <dl
            id="ai-alpha-glossary-body"
            className="sv2-aialpha-glossary-grid"
            data-testid="ai-alpha-glossary-body"
          >
            {AI_ALPHA_GLOSSARY_ITEMS.map(item => (
              <div key={item.term} className="sv2-aialpha-glossary-item">
                <dt>
                  <span className="sv2-aialpha-glossary-term">{item.term}</span>
                  <span className="sv2-aialpha-glossary-short">{item.shortLabel}</span>
                </dt>
                <dd>{item.description}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    </Panel>
  );
}
