import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  BookOpen,
  Bot,
  Check,
  CheckCircle2,
  ChevronRight,
  ClipboardList,
  Copy,
  Download,
  ExternalLink,
  HelpCircle,
  Info,
  RotateCcw,
  ShieldAlert,
  SlidersHorizontal,
  Workflow,
} from 'lucide-react';
import { DEFAULT_PAPER_MAX_QTY } from '../../shared/contracts';
import { isPortfolioRule } from '../../shared/portfolio-rules';
import { won, type Strategy } from '../../shared/model';
import { isBasicRealtimeSma } from '../../shared/strategy-rules';
import {
  tradingTerms,
  planLimits,
  type PlanKind,
  type PlanRecord,
  type PlanVersion,
  type TradingSettingsData,
  type TradingTerms,
} from '../../shared/trading-plan';
import { defaultOncePolicy, defaultStrategyPolicy, krxHours, validOncePolicy } from '../../shared/trading-policy';
import { Panel } from '../components/ui';
import {
  buildAutopilotPolicyLink,
  readAutopilotSnapshot,
  summarizeAutopilotLimits,
  type AutopilotLimitsSummary,
  type AutopilotPolicyLinkTarget,
} from '../components/paper-autopilot-helpers';
import { PaperQuantitySetting } from '../components/PaperQuantitySetting';
import { RiskLimitSettings } from '../components/RiskLimitSettings';
import { TradingSettingsHelpPanel } from '../components/TradingSettingsHelpPanel';
import { NumberField, priceNames, TradingPolicyFields } from '../components/TradingPolicyFields';
import { useServerNow, useWorkbench } from '../context';
import { formatRuleSummary } from './research-rule-form';
import {
  buildFixedFilePath,
  buildFixedLaunchCommand,
  buildTradingDiagnosticMarkdown,
  buildTradingDiagnosticPayload,
  classifyDiffRow,
  classifyKisStrategy,
  copyTextSafely,
  downloadLocalFile,
  evaluateGeneralLimitCascade,
  evaluateOncePreflight,
  evaluateRiskLimitWarnings,
  evaluateStrategyPreflight,
  formatLocalKstTime,
  formatServerFileStamp,
  getValidServerNow,
  isoFromKstInput,
  isKisConfirmedDaily,
  kisContractBlockReason,
  kstDateFromMs,
  kstFromIso,
  summarizeKisStrategies,
  type DiffStatus,
  type PreflightSeverity,
  type PreflightSummary,
} from './trading-settings-helpers';
import './trading-settings-v2.css';

const home = '/settings/trading';
const titles = { general: '일반 주문·위험', once: '다음 한정 실행', strategy: '다음 전략 계약' };

/** 확정 일봉 기반 KIS 모의 계약 고정 시 전용 원장 복사·비자동 반영 안내 문구. */
const CONFIRMED_DAILY_CONTRACT_NOTICE =
  '고정 시점의 검증 완료 일봉을 전용 원장에 복사하여 세션 직전 개장일 봉과 일치할 때 당일 1회 집행하며, 고정 이후 추가 수집한 일봉은 기존 전용 원장에 자동 반영되지 않습니다.';

const stages = ['대상·기간', '한도·조건', '검토·고정'];

const DIFF_BADGE_LABELS: Record<Exclude<DiffStatus, 'same'>, string> = {
  changed: '변경',
  added: '신규',
  removed: '해제',
  custom: '기본값 변경',
};

const PREFLIGHT_LABELS: Record<PreflightSeverity, string> = {
  ok: '준비 완료',
  info: '안내',
  warn: '주의',
  block: '차단',
  unknown: '미확인',
};

/** 저장된 계획 스냅샷에서 규칙·오버레이·기간 조건을 복원한다(레거시 기본 SMA 스냅샷을 현재 전략으로 덮어쓰지 않음). */
function snapshotStrategyConditions(
  plan: PlanVersion | undefined,
  fallback: Strategy | undefined,
): Pick<Strategy, 'rule' | 'overlay' | 'fast' | 'slow'> | undefined {
  if (plan?.fast && plan.slow) {
    return { rule: plan.rule, overlay: plan.overlay, fast: plan.fast, slow: plan.slow };
  }
  if (plan?.rule) {
    return { rule: plan.rule, overlay: plan.overlay, fast: fallback?.fast ?? 5, slow: fallback?.slow ?? 20 };
  }
  return fallback;
}

/** 저장 전략의 실제 규칙·파라미터·오버레이 요약을 반환한다(다중 규칙을 5/20 교차로 오표시하지 않음). */
function formatTradingStrategyRule(strategy: Pick<Strategy, 'rule' | 'overlay' | 'fast' | 'slow'>): string {
  if (isBasicRealtimeSma(strategy.rule, strategy.overlay, strategy.slow)) {
    const fast = strategy.rule?.kind === 'ma_crossover' ? strategy.rule.fast : strategy.fast;
    const slow = strategy.rule?.kind === 'ma_crossover' ? strategy.rule.slow : strategy.slow;
    return `${fast}/${slow} 교차`;
  }
  const rule = strategy.rule ?? {
    kind: 'ma_crossover' as const,
    maType: 'sma' as const,
    fast: strategy.fast,
    slow: strategy.slow,
  };
  return formatRuleSummary(rule, strategy.overlay);
}

/**
 * 새 초안의 기본값을 `validServerNow` 기준으로 생성한다.
 * 기기 시계 폴백을 사용하지 않으며, 기준 시각이 없으면 빈 날짜·시각으로 둔다.
 */
function defaults(kind: PlanKind, strategy: Strategy | undefined, validServerNow: number | null): TradingTerms {
  const start = validServerNow !== null ? new Date(validServerNow).toISOString() : '';
  const end = validServerNow !== null ? new Date(validServerNow + 600_000).toISOString() : '';
  const todayKst = validServerNow !== null ? kstDateFromMs(validServerNow) : '';
  return kind === 'once'
    ? {
        kind,
        date: todayKst,
        policy: defaultOncePolicy(todayKst),
        code: '005930',
        orderType: 'limit',
        maxQty: 1,
        maxAmount: 100000,
        allowExistingHolding: false,
        cancelProbe: false,
      }
    : {
        kind,
        strategyId: strategy?.id ?? '',
        revision: strategy?.revision ?? 1,
        startsAt: start,
        endsAt: end,
        maxOrderAmount: 100000,
        maxAttempts: 1,
        maxTotalAmount: 100000,
        sellPolicy: 'deny',
        policy: defaultStrategyPolicy(),
      };
}

function description(t: TradingTerms, ruleSummary?: string): [string, string][] {
  const p = t.policy;
  const rows: [string, string][] =
    t.kind === 'once'
      ? [
          ['실행일', t.date],
          ['종목', t.code],
          [
            '주문 방식',
            (t.orderType === 'market' ? '시장가 ' : '지정가 ') + (t.policy?.side === 'sell' ? '매도' : '매수'),
          ],
          ['수량 상한', t.maxQty + '주'],
          ['금액 상한', won(t.maxAmount) + '원'],
          ['기존 보유 종목 매수', t.policy?.side === 'sell' ? '매도 시 미적용' : t.allowExistingHolding ? '허용' : '차단'],
          ['잔량 취소', t.cancelProbe ? '한정 API 1회' : '모의 앱 수동 대응'],
        ]
      : [
          ['저장 전략', t.strategyId + ' · revision ' + t.revision],
          ...(ruleSummary ? [['신호 규칙', ruleSummary] as [string, string]] : []),
          ['시작', formatLocalKstTime(t.startsAt)],
          ['종료', formatLocalKstTime(t.endsAt)],
          ['주문당 금액', won(t.maxOrderAmount) + '원'],
          ['총 시도', t.maxAttempts + '회'],
          ['누적 금액', won(t.maxTotalAmount) + '원'],
          [
            '매도 범위',
            t.sellPolicy === 'account'
              ? '기존 계좌 보유 포함'
              : t.sellPolicy === 'contract'
                ? '계약 체결분만'
                : '매수만',
          ],
        ];
  if (p) {
    rows.push(
      ['KIS 응답 대기', p.requestSeconds + '초'],
      ['잔고 전체 조회', p.balanceSeconds + '초'],
      ['호출 간 추가 대기', p.extraSpacingMs + 'ms'],
      ['종목 마스터', p.masterDays + '일 이내'],
      ['실행 시간창', p.session.open + '~' + p.session.close + ' KST'],
      ['시세 유효시간', p.quoteSeconds + '초'],
      ['시세 재연결', p.reconnects + '회'],
      ['실시간 수신 대기', p.silenceSeconds + '초'],
      ['복구 근거 유효시간', p.recoverySeconds + '초'],
    );
    if (p.exchangeNotice)
      rows.push(
        ['공식 공지 거래일', p.exchangeNotice.date],
        ['공지 정규장', p.exchangeNotice.open + '~' + p.exchangeNotice.close],
        ['공지 출처', p.exchangeNotice.source],
      );
    if ('signalSeconds' in p)
      rows.push(
        ['원 신호 유효시간', p.signalSeconds + '초'],
        ['전략 주문 방식', p.orderType === 'market' ? '시장가 · 상한가로 예약' : '신호 가격 지정가'],
      );
    else {
      if (t.kind === 'once' && t.orderType === 'limit')
        rows.push(
          ['지정가 기준', priceNames[p.priceMode]],
          [
            p.priceMode === 'cappedCurrent' ? '매수 단가 상한' : '고정 단가',
            p.limitPrice ? won(p.limitPrice) + '원' : '재조회 현재가',
          ],
        );
      rows.push(
        ['기존 미체결', p.allowPending ? '예약 반영 후 허용' : '차단'],
        ['매수 후 남길 현금', won(p.cashReserve) + '원'],
        ['승인 소진', p.consumeAt === 'validated' ? '사전검사 통과 후' : '사전검사 시작 시'],
        ['조회·잔량 대응', p.observationSeconds + '초'],
      );
    }
  }
  return rows;
}

/**
 * 3단계 검토·고정용 Diff 비교표.
 * `<td>` 원문 텍스트 계약을 100% 보존하면서 변경·신규·해제·기본값 변경 행을 강조하고,
 * 변경 없는 기본 정책 행(`KIS 응답 대기` 등)은 `<details className="plan-more">` 내부에 초기 접힘 유지한다.
 */
function Comparison({
  next,
  previous,
  source = '이전 고정본',
  nextRuleSummary,
  previousRuleSummary,
}: {
  next: TradingTerms;
  previous?: TradingTerms;
  source?: string;
  nextRuleSummary?: string;
  previousRuleSummary?: string;
}) {
  const before = new Map(previous ? description(previous, previousRuleSummary) : []);
  const rows = new Map(description(next, nextRuleSummary));
  const primary = new Set([
    '실행일', '종목', '주문 방식', '수량 상한', '금액 상한', '기존 보유 종목 매수', '잔량 취소', '지정가 기준',
    '고정 단가', '매수 단가 상한', '저장 전략', '신호 규칙', '시작', '종료', '주문당 금액', '총 시도', '누적 금액',
    '매도 범위', '전략 주문 방식', '실행 시간창', '원 신호 유효시간', '시세 유효시간',
  ]);
  const standard = new Map(
    description(
      next.kind === 'once'
        ? { ...next, policy: defaultOncePolicy(next.date) }
        : { ...next, policy: defaultStrategyPolicy() },
      nextRuleSummary,
    ),
  );
  const keys = [...new Set([...rows.keys(), ...before.keys()])];
  const emphasized = [...primary].filter(key => rows.has(key) || before.has(key));
  emphasized.push(
    ...keys.filter(
      key =>
        !primary.has(key) &&
        ((previous && before.get(key) !== rows.get(key)) || (next.policy && standard.get(key) !== rows.get(key))),
    ),
  );
  const other = keys.filter(key => !emphasized.includes(key));

  const statusMap = new Map<string, DiffStatus>();
  let changedCount = 0;
  let addedCount = 0;
  let removedCount = 0;
  let customCount = 0;
  for (const key of keys) {
    const status = classifyDiffRow(
      key,
      Boolean(previous),
      before.get(key),
      rows.get(key),
      standard.get(key),
      Boolean(next.policy),
    );
    statusMap.set(key, status);
    if (status === 'changed') changedCount++;
    else if (status === 'added') addedCount++;
    else if (status === 'removed') removedCount++;
    else if (status === 'custom') customCount++;
  }
  const totalPreviousDiff = changedCount + addedCount + removedCount;

  function table(items: string[], caption: string) {
    return (
      <table className="plan-comparison">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">항목</th>
            {previous && <th scope="col">{source}</th>}
            <th scope="col">다음 설정</th>
          </tr>
        </thead>
        <tbody>
          {items.map(key => {
            const status = statusMap.get(key) ?? 'same';
            return (
              <tr key={key} className={status !== 'same' ? `ts-diff-row ts-diff-${status}` : undefined}>
                <th scope="row">
                  <span>{key}</span>
                  {status !== 'same' && (
                    <span className={`ts-diff-badge ts-diff-${status}`}>{DIFF_BADGE_LABELS[status]}</span>
                  )}
                </th>
                {previous && <td>{before.get(key) ?? '없음'}</td>}
                <td>{rows.get(key) ?? '해제'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    );
  }

  return (
    <div id="ts-comparison" className="ts-comparison-wrap ts-anchor" tabIndex={-1}>
      <div className="ts-diff-summary" role="group" aria-label="변경 항목 요약">
        {previous ? (
          totalPreviousDiff > 0 ? (
            <>
              <span className="ts-diff-pill has-changes">{source} 대비 변경 {totalPreviousDiff}건</span>
              <span className="ts-diff-breakdown">
                변경 {changedCount} · 신규 {addedCount} · 해제 {removedCount}
              </span>
            </>
          ) : (
            <span className="ts-diff-pill">{source}과 차이 없음 (변경 0건)</span>
          )
        ) : customCount > 0 ? (
          <span className="ts-diff-pill has-changes">기본 정책 대비 수정 {customCount}건</span>
        ) : (
          <span className="ts-diff-pill">기본 정책 유지 (수정 0건)</span>
        )}
      </div>
      {table(emphasized, '대상·주문 한도와 변경 조건')}
      {other.length > 0 && (
        <details className="plan-more">
          <summary>나머지 실행 조건 {other.length}개</summary>
          {table(other, '추가 실행 조건')}
        </details>
      )}
    </div>
  );
}

/** 실시간 사전 점검(Pre-flight) 카드. */
function PreflightCard({ summary }: { summary: PreflightSummary }) {
  function renderIcon(severity: PreflightSeverity) {
    if (severity === 'ok') return <CheckCircle2 size={14} aria-hidden="true" />;
    if (severity === 'block') return <ShieldAlert size={14} aria-hidden="true" />;
    if (severity === 'warn') return <AlertTriangle size={14} aria-hidden="true" />;
    if (severity === 'unknown') return <HelpCircle size={14} aria-hidden="true" />;
    return <Info size={14} aria-hidden="true" />;
  }

  return (
    <section id="ts-preflight" className="panel ts-preflight ts-anchor" aria-label="실시간 사전 점검" tabIndex={-1}>
      <header className="ts-preflight-head">
        <div>
          <h3>실시간 사전 점검</h3>
          <p className="ts-preflight-sub">추가 API 요청 0건 · 공유 정책·달력 기준 클라이언트 검증</p>
        </div>
        <span
          className={
            'ts-preflight-count' +
            (summary.blockCount > 0 ? ' tone-block' : summary.warnCount > 0 ? ' tone-warn' : ' tone-ok')
          }
        >
          준비 완료 {summary.readyCount}/{summary.evaluatedCount}
          {summary.externalUnverifiedCount > 0 ? ` · 외부 미확인 ${summary.externalUnverifiedCount}건` : ''}
        </span>
      </header>

      {summary.effectiveCaps.length > 0 && (
        <div className="ts-caps-box" role="group" aria-label="공통 한도 대비 실효 적용 상한">
          <h4>공통 한도 대비 실효 상한</h4>
          <dl className="ts-caps-grid">
            {summary.effectiveCaps.map(cap => (
              <div key={cap.label}>
                <dt>{cap.label}</dt>
                <dd>{cap.value}</dd>
                {cap.note && <small>{cap.note}</small>}
              </div>
            ))}
          </dl>
        </div>
      )}

      <ul className="ts-preflight-list">
        {summary.items.map(item => (
          <li key={item.id} className={`ts-preflight-item sev-${item.severity}`}>
            <div className="ts-preflight-row">
              <span className={`ts-preflight-badge sev-${item.severity}`}>
                {renderIcon(item.severity)}
                {PREFLIGHT_LABELS[item.severity]}
              </span>
              <strong>{item.label}</strong>
              {item.externalUnverified && <span className="ts-unverified-tag">집계 제외</span>}
            </div>
            <p>{item.detail}</p>
            {item.linkTo && item.linkLabel && (
              <Link className="text-link ts-preflight-link" to={item.linkTo}>
                {item.linkLabel}
                <ExternalLink size={12} aria-hidden="true" />
              </Link>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** 상단 초슬림 1줄 컨트롤 바 + 기본 접힘 4탭 WAI-ARIA 도움말 래퍼. */
type QuickNavItem =
  | { type: 'hash'; hash: string; label: string }
  | { type: 'route'; to: string; label: string };

function TradingToolsBar({
  quickNav,
  helpOpen,
  helpPanelId,
  helpToggleRef,
  onToggleHelp,
  onCloseHelp,
}: {
  quickNav: QuickNavItem[];
  helpOpen: boolean;
  helpPanelId: string;
  helpToggleRef: React.RefObject<HTMLButtonElement | null>;
  onToggleHelp: () => void;
  onCloseHelp: () => void;
}) {
  function handleHashJump(hash: string) {
    const id = hash.replace(/^#/, '');
    const target = document.getElementById(id);
    if (target) {
      if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
      target.scrollIntoView({ behavior: 'auto', block: 'start' });
      target.focus({ preventScroll: true });
    }
  }

  return (
    <>
      <div className="ts-tools">
        <button
          ref={helpToggleRef}
          type="button"
          className="button secondary ts-help-toggle"
          aria-expanded={helpOpen}
          aria-controls={helpOpen ? helpPanelId : undefined}
          onClick={onToggleHelp}
        >
          <BookOpen size={14} aria-hidden="true" />
          매매 설정 사용방법
        </button>
        <nav className="ts-quick-nav" aria-label="매매 설정 빠른 이동">
          {quickNav.map(item =>
            item.type === 'hash' ? (
              <a
                key={item.hash}
                href={item.hash}
                onClick={event => {
                  event.preventDefault();
                  handleHashJump(item.hash);
                }}
              >
                {item.label}
              </a>
            ) : (
              <Link key={item.to + item.label} to={item.to}>
                {item.label}
              </Link>
            ),
          )}
        </nav>
      </div>
      {helpOpen && <TradingSettingsHelpPanel panelId={helpPanelId} onClose={onCloseHelp} />}
    </>
  );
}

/** 자율 모의매매 정책 한도 읽기 전용 요약 카드(`/settings/trading` 허브·`/general` 공용). */
function AutopilotLimitsSummaryCard({
  id,
  summary,
  policyLink,
}: {
  id: string;
  summary: AutopilotLimitsSummary;
  policyLink?: AutopilotPolicyLinkTarget;
}) {
  return (
    <section
      id={id}
      className="panel ts-autopilot-summary ts-anchor"
      aria-label="자율 모의매매 정책 한도 요약"
      data-testid="trading-settings-autopilot-limits"
      tabIndex={-1}
    >
      <div className="ts-autopilot-head">
        <div className="ts-autopilot-title-row">
          <Bot size={16} aria-hidden="true" />
          <h3>{summary.title}</h3>
          <span className={`ts-card-badge ${summary.executionMode === 'shadow' ? 'tone-info' : 'tone-warn'}`}>
            {summary.executionModeLabel}
          </span>
        </div>
        <Link
          className="text-link ts-autopilot-link"
          to={policyLink?.to ?? summary.policyHref}
          state={policyLink?.state}
        >
          자율매매 정책 설정 열기 ↗
        </Link>
      </div>
      <dl className="ts-autopilot-grid">
        <div>
          <dt>1회 최대 주문금액</dt>
          <dd>
            실효 {won(summary.effectiveMaxOrderAmount)}원
            <small>정책 {won(summary.policyMaxOrderAmount)}원</small>
          </dd>
        </div>
        <div>
          <dt>종목당 최대 금액</dt>
          <dd>
            실효 {won(summary.effectiveMaxPositionAmount)}원
            <small>정책 {won(summary.policyMaxPositionAmount)}원</small>
          </dd>
        </div>
        <div>
          <dt>일일 손실 한도</dt>
          <dd>
            실효 {won(summary.effectiveDailyLossLimit)}원
            <small>정책 {won(summary.policyDailyLossLimit)}원</small>
          </dd>
        </div>
        <div>
          <dt>실행 모드</dt>
          <dd>
            {summary.executionModeLabel}
            <small>{summary.armedLabel}</small>
          </dd>
        </div>
      </dl>
      <p className="ts-autopilot-note">{summary.guidance}</p>
    </section>
  );
}

/** 비밀값 0바이트 로컬 진단 백업 섹션(목차 허브·전용 읽기 전용 공용). */
function DiagnosticBackupSection({
  id,
  onDownloadJson,
  onCopyMarkdown,
  feedback,
}: {
  id?: string;
  onDownloadJson: () => void;
  onCopyMarkdown: () => void;
  feedback: string;
}) {
  return (
    <section
      id={id}
      className="panel ts-backup-panel ts-anchor"
      aria-label="로컬 진단 백업"
      tabIndex={id ? -1 : undefined}
    >
      <div className="ts-backup-head">
        <div>
          <h3>로컬 진단 백업</h3>
          <p className="ts-backup-sub">
            화이트리스트 표시 필드만 브라우저 내부에서 직렬화합니다(비밀값 0바이트 · 서버 쓰기 0건). 종목 마스터·거래정지·확정
            일봉 커버리지는 미확인으로 기록되며 <Link className="text-link" to="/data">데이터 상태(/data)</Link>에서 확인합니다.
          </p>
        </div>
        <div className="ts-backup-actions">
          <button type="button" className="button secondary small-button" onClick={onDownloadJson}>
            <Download size={13} aria-hidden="true" />
            진단 JSON 다운로드
          </button>
          <button type="button" className="button secondary small-button" onClick={onCopyMarkdown}>
            <Copy size={13} aria-hidden="true" />
            Markdown 요약 복사
          </button>
        </div>
      </div>
      {feedback && (
        <p className="ts-live-note" role="status" aria-live="polite">
          <Check size={13} aria-hidden="true" />
          {feedback}
        </p>
      )}
    </section>
  );
}

function initialEdit(key: string, base: string | null, fallback: TradingTerms) {
  try {
    const cached = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (
      cached &&
      cached.base === base &&
      cached.terms?.kind === fallback.kind &&
      Object.entries(fallback).every(([field, value]) => typeof cached.terms[field] === typeof value)
    )
      return cached.terms as TradingTerms;
  } catch {
    /* Optional, tab-scoped navigation draft. */
  }
  return fallback;
}

function Editor({
  kind,
  step,
  data,
  update,
  refresh,
  checking,
}: {
  kind: PlanKind;
  step: number;
  data: TradingSettingsData;
  update: (p: PlanRecord) => void;
  refresh: () => void;
  checking: boolean;
}) {
  const { state, act, available, busy, server } = useWorkbench();
  const serverNow = useServerNow();
  const validServerNow = getValidServerNow(serverNow);
  const navigationState = useLocation().state;
  const [params] = useSearchParams();
  const go = useNavigate();
  const record = data.plans[kind];
  const initial = record?.draft;
  const id = initial?.id ?? null;
  const requestedId = kind === 'strategy' ? params.get('strategy') : null;
  const key = 'trading-draft-' + server?.instanceId + '-' + kind + (requestedId ? ':' + requestedId : '');
  const strategies = state.strategies.filter(s => s.environment === 'kis-paper');
  const [base, setBase] = useState(id);
  const userEditedRef = useRef(false);
  const [terms, setTerms] = useState<TradingTerms>(() => {
    let fallback = initial?.terms ?? defaults(kind, strategies[0], validServerNow);
    if (requestedId && fallback.kind === 'strategy' && fallback.strategyId !== requestedId) {
      const requested = strategies.find(s => s.id === requestedId);
      fallback = { ...fallback, strategyId: requested?.id ?? '', revision: requested?.revision ?? 1 };
    }
    return initialEdit(key, id, fallback);
  });
  const [error, setError] = useState('');
  const errorRef = useRef<HTMLParagraphElement>(null);
  const [copied, setCopied] = useState<TradingTerms | undefined>(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(key + '-comparison') ?? 'null');
      if (saved?.base === base) return tradingTerms.parse(saved.terms);
    } catch {
      /* No valid comparison for this revision. */
    }
    return undefined;
  });
  const [importText, setImportText] = useState('');
  const [newStrategy, setNewStrategy] = useState<{
    name: string;
    code: string;
    qty: number;
    fast: number;
    slow: number;
  } | null>(null);
  const [fixCopyFeedback, setFixCopyFeedback] = useState('');
  const headingRef = useRef<HTMLHeadingElement>(null);
  const fixedRef = useRef<HTMLParagraphElement>(null);
  const policyRef = useRef<HTMLDetailsElement>(null);

  // 초기 마운트 시 기준 시각이 비어 있었고 사용자가 아직 편집하지 않은 신규 초안이면 유효 serverNow로 기본 날짜·기간을 채운다.
  useEffect(() => {
    if (initial || userEditedRef.current || validServerNow === null) return;
    setTerms(prev => {
      if (prev.kind === 'once' && !prev.date) {
        const today = kstDateFromMs(validServerNow);
        return { ...prev, date: today, policy: defaultOncePolicy(today) };
      }
      if (prev.kind === 'strategy' && !prev.startsAt && !prev.endsAt) {
        return {
          ...prev,
          startsAt: new Date(validServerNow).toISOString(),
          endsAt: new Date(validServerNow + 600_000).toISOString(),
        };
      }
      return prev;
    });
  }, [initial, validServerNow]);

  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
  }, [step]);

  useEffect(() => {
    if (!fixCopyFeedback) return;
    const timer = window.setTimeout(() => setFixCopyFeedback(''), 4000);
    return () => window.clearTimeout(timer);
  }, [fixCopyFeedback]);

  const locked = busy || checking || !available || base !== id;
  const selected = terms.kind === 'strategy' ? strategies.find(s => s.id === terms.strategyId) : undefined;
  const selectedCompat = selected ? classifyKisStrategy(selected) : null;
  const selectedBlockReason = selected ? kisContractBlockReason(selected) : '';
  const selectedUnsupported = Boolean(selectedBlockReason);
  const selectedConfirmedDaily = Boolean(selected && isKisConfirmedDaily(selected));
  const savedStrategyId = initial?.terms.kind === 'strategy' ? initial.terms.strategyId : undefined;
  const savedStrategy = savedStrategyId ? strategies.find(s => s.id === savedStrategyId) : undefined;
  const savedConditions = snapshotStrategyConditions(initial, savedStrategy ?? selected);
  const previousPlan = record?.previous;
  const previousStrategyId = previousPlan?.terms.kind === 'strategy' ? previousPlan.terms.strategyId : undefined;
  const previousFallback = previousStrategyId ? strategies.find(s => s.id === previousStrategyId) : undefined;
  const previousConditions = snapshotStrategyConditions(previousPlan, previousFallback);
  const studioDraftState = selected
    ? {
        backtestDraft: {
          code: isPortfolioRule(selected.rule) ? selected.rule.assets[0] : selected.code,
          rule: selected.rule ?? {
            kind: 'ma_crossover' as const,
            maType: 'sma' as const,
            fast: selected.fast,
            slow: selected.slow,
          },
          ...(!isPortfolioRule(selected.rule) && selected.overlay ? { overlay: selected.overlay } : {}),
        },
      }
    : undefined;
  const mismatch = available && terms.kind === 'strategy' && (!selected || selected.revision !== terms.revision);
  const parsedTerms = tradingTerms.safeParse(terms);
  const saved =
    !!initial &&
    parsedTerms.success &&
    JSON.stringify(tradingTerms.safeParse(initial.terms).data) === JSON.stringify(parsedTerms.data);
  const limitsChanged =
    available && !!initial && !initial.fixed && JSON.stringify(initial.limits) !== JSON.stringify(planLimits(state));
  const reviewConditions = saved && savedConditions ? savedConditions : selected;
  const reviewConfirmedDaily = Boolean(reviewConditions && isKisConfirmedDaily(reviewConditions));
  const nextRuleSummary =
    terms.kind === 'strategy' && reviewConditions ? formatTradingStrategyRule(reviewConditions) : undefined;
  const previousTerms = copied ?? record?.previous?.terms;
  const copiedStrategy =
    copied?.kind === 'strategy' ? strategies.find(s => s.id === copied.strategyId) : undefined;
  const previousRuleSummary =
    previousTerms?.kind === 'strategy'
      ? copied
        ? copiedStrategy
          ? formatTradingStrategyRule(copiedStrategy)
          : undefined
        : previousConditions
          ? formatTradingStrategyRule(previousConditions)
          : undefined
      : undefined;

  const preflight =
    terms.kind === 'once'
      ? evaluateOncePreflight(terms, state, available, validServerNow)
      : evaluateStrategyPreflight(terms, selected, state, available, validServerNow);

  function edit(t: TradingTerms) {
    userEditedRef.current = true;
    if (!t.policy)
      t = t.kind === 'once' ? { ...t, policy: defaultOncePolicy(t.date) } : { ...t, policy: defaultStrategyPolicy() };
    setTerms(t);
    setError('');
    try {
      sessionStorage.setItem(key, JSON.stringify({ base, terms: t }));
    } catch {
      /* Saving to the server remains available. */
    }
  }

  function goto(s: number) {
    setError('');
    go(home + '/' + kind + '/' + s + locationSearch(), { state: navigationState });
  }

  function locationSearch() {
    return params.size ? '?' + params.toString() : '';
  }

  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  async function advance(e: FormEvent) {
    e.preventDefault();
    if (locked) return;
    if (selectedUnsupported) {
      setError(`${selectedBlockReason} KIS 모의 계약으로 진행하거나 저장할 수 없습니다.`);
      return;
    }
    if (mismatch) {
      setError('현재 revision의 저장 전략을 다시 선택하세요.');
      return;
    }
    if (step === 1) {
      if (terms.kind === 'strategy' && !(Date.parse(terms.startsAt) < Date.parse(terms.endsAt))) {
        setError('종료 시각은 시작 시각보다 늦어야 합니다.');
        return;
      }
      goto(2);
      return;
    }
    if (!parsedTerms.success) {
      if (policyRef.current) policyRef.current.open = true;
      setError(parsedTerms.error.issues.map(i => i.message).join(' · '));
      return;
    }
    try {
      if (step === 2 && saved && !limitsChanged) {
        goto(3);
        return;
      }
      const fixing = step === 3;
      if (fixing && (!saved || initial?.fixed || !data.canFix || limitsChanged)) {
        setError('먼저 지원되는 초안을 저장하고 검토하세요.');
        return;
      }
      const result = await act<{ plan: PlanRecord }>(
        fixing ? 'trading-settings/fix' : 'trading-settings/draft',
        fixing ? { kind, expectedId: base } : { expectedId: base, terms: parsedTerms.data },
      );
      if (copied) {
        try {
          sessionStorage.setItem(key + '-comparison', JSON.stringify({ base: result.plan.draft.id, terms: copied }));
        } catch {
          /* Optional cache. */
        }
      }
      update(result.plan);
      setBase(result.plan.draft.id);
      setTerms(result.plan.draft.terms);
      try {
        sessionStorage.removeItem(key);
      } catch {
        /* Optional cache. */
      }
      if (!fixing) goto(3);
    } catch (err) {
      setError(err instanceof Error ? err.message : '저장 실패');
      refresh();
    }
  }

  const fixed = initial?.fixed && saved;
  const wasFixed = useRef(fixed);
  useEffect(() => {
    if (fixed && !wasFixed.current && step === 3) {
      setError('');
      fixedRef.current?.focus();
    }
    wasFixed.current = fixed;
  }, [fixed, step]);

  const fixedFilePath = fixed && initial?.runId ? buildFixedFilePath(kind, initial.id, initial.runId) : '';
  const fixedLaunchCommand = fixed && initial?.runId ? buildFixedLaunchCommand(kind, initial.id, initial.runId) : '';
  const fixedLaunchPreview = fixed
    ? `${kind === 'once' ? 'KIS_PAPER_APPROVAL_FILE' : 'KIS_STRATEGY_CONTRACT_FILE'}=".local/<위 고정 파일 경로>" infisical secrets-manager run --env dev --path /kis -- npm start`
    : '';

  async function handleCopyFixed(text: string, label: string) {
    const ok = await copyTextSafely(text);
    setFixCopyFeedback(
      ok
        ? `${label}을(를) 클립보드에 복사했습니다. 비밀값 0바이트.`
        : `${label} 복사에 실패했습니다. 화면의 값을 직접 선택해 복사하세요.`,
    );
  }

  return (
    <div className="ts-wizard-wrap">
      <nav id="ts-stepper" className="ts-stepper ts-anchor" aria-label="매매 설정 3단계 진행" tabIndex={-1}>
        <ol>
          {stages.map((label, index) => {
            const num = index + 1;
            const stateClass = num < step || (num === 3 && fixed) ? 'done' : num === step ? 'current' : 'pending';
            return (
              <li
                key={label}
                className={`ts-step ${stateClass}`}
                aria-current={num === step ? 'step' : undefined}
              >
                <span className="ts-step-num" aria-hidden="true">
                  {stateClass === 'done' ? <Check size={12} /> : num}
                </span>
                <span className="ts-step-label">
                  {num} {label}
                </span>
              </li>
            );
          })}
        </ol>
      </nav>

      <div className="ts-wizard-grid">
        <Panel className="plan-editor">
          <header className="panel-head">
            <h2 tabIndex={-1} ref={headingRef}>
              {stages[step - 1]}
            </h2>
            <span>{step} / 3</span>
          </header>
          {error && (
            <p role="alert" tabIndex={-1} ref={errorRef}>
              {error}
            </p>
          )}
          {!available && <p role="status">로컬 상태 미확인 · 최신 한도와 전략을 확인할 때까지 편집이 잠깁니다.</p>}
          {checking && step !== 3 && <p role="status">저장 상태를 원장에서 다시 확인하는 중입니다.</p>}
          {base !== id && !checking && (
            <>
              <p role="alert">다른 화면에서 초안이 변경됐습니다. 최신 저장본을 확인하세요.</p>
              <button
                className="button secondary"
                onClick={() => {
                  setCopied(undefined);
                  setBase(id);
                  userEditedRef.current = false;
                  setTerms(initial?.terms ?? defaults(kind, strategies[0], validServerNow));
                  setError('');
                  goto(1);
                }}
              >
                최신 저장본 다시 열기
              </button>
            </>
          )}
          <form onSubmit={advance}>
            <fieldset className="plan-fields" disabled={locked}>
              {step > 1 && mismatch && (
                <p role="alert">저장 전략을 확인할 수 없거나 revision이 변경됐습니다. 대상·기간에서 다시 선택하세요.</p>
              )}
              {step === 2 &&
                selected &&
                !selectedUnsupported &&
                !isBasicRealtimeSma(selected.rule, selected.overlay, selected.slow) && (
                  <p>
                    {selected.name} · {formatTradingStrategyRule(selected)}
                  </p>
                )}
              {step > 1 && selectedUnsupported && selected && (
                <div role="alert" className="plan-phase">
                  <p>
                    선택한 전략({selected.name} · {formatTradingStrategyRule(selected)})은 KIS 모의 계약 대상이 아닙니다.{' '}
                    {selectedBlockReason}
                  </p>
                  <p>
                    <Link to={home + '/strategy/1' + locationSearch()}>대상·기간(1단계)으로 돌아가기</Link>
                  </p>
                </div>
              )}
              {step === 1 && terms.kind === 'once' && (
                <>
                  <label className="field">
                    실행일 (KST)
                    <input
                      type="date"
                      required
                      value={terms.date}
                      onChange={e => {
                        const policy = terms.policy ?? defaultOncePolicy(terms.date);
                        const previous = krxHours(terms.date, policy.exchangeNotice);
                        const defaultWindow =
                          policy.session.open === previous.open && policy.session.close === previous.close;
                        edit({
                          ...terms,
                          date: e.target.value,
                          policy: {
                            ...policy,
                            exchangeNotice: undefined,
                            session: defaultWindow ? krxHours(e.target.value) : policy.session,
                          },
                        });
                      }}
                    />
                  </label>
                  <label className="field">
                    주문 방식
                    <select
                      value={terms.orderType}
                      onChange={e =>
                        edit({
                          ...terms,
                          orderType: e.target.value as 'market' | 'limit',
                          cancelProbe: false,
                          policy: {
                            ...(terms.policy ?? defaultOncePolicy(terms.date)),
                            priceMode: 'current',
                            limitPrice: undefined,
                          },
                        })
                      }
                    >
                      <option value="limit">지정가</option>
                      <option value="market">시장가</option>
                    </select>
                  </label>
                  <label className="field">
                    대상 종목
                    <input
                      list="plan-symbols"
                      required
                      pattern="[0-9]{6}"
                      maxLength={6}
                      value={terms.code}
                      onChange={e => edit({ ...terms, code: e.target.value })}
                    />
                    <datalist id="plan-symbols">
                      <option value="005930">삼성전자</option>
                      <option value="069500">KODEX 200</option>
                    </datalist>
                  </label>
                  <p className="muted">
                    다른 국내 주식·ETF는 6자리 종목코드를 입력하고 <Link to="/data">데이터</Link>에서 종목 마스터를
                    갱신하세요.
                  </p>
                  <label className="field">
                    주문 방향
                    <select
                      value={terms.policy?.side ?? 'buy'}
                      onChange={e =>
                        edit({
                          ...terms,
                          cancelProbe: false,
                          policy: {
                            ...(terms.policy ?? defaultOncePolicy(terms.date)),
                            side: e.target.value as 'buy' | 'sell',
                            ...(e.target.value === 'sell' &&
                              terms.policy?.priceMode === 'cappedCurrent' && {
                                priceMode: 'current' as const,
                                limitPrice: undefined,
                              }),
                          },
                        })
                      }
                    >
                      <option value="buy">매수</option>
                      <option value="sell">매도</option>
                    </select>
                  </label>
                </>
              )}
              {step === 1 && terms.kind === 'strategy' && (
                <>
                  <label className="field">
                    저장 KIS 전략
                    <select
                      required
                      value={terms.strategyId}
                      onChange={e => {
                        const s = strategies.find(v => v.id === e.target.value);
                        if (s) {
                          if (!isBasicRealtimeSma(s.rule, s.overlay, s.slow)) setNewStrategy(null);
                          edit({ ...terms, strategyId: s.id, revision: s.revision ?? 1 });
                        }
                      }}
                    >
                      <option value="">전략 선택</option>
                      {strategies.map(s => (
                        <option key={s.id} value={s.id}>
                          {s.name} · {s.code}
                        </option>
                      ))}
                    </select>
                  </label>
                  {available && selected && (
                    <>
                      <div className="ts-selected-strategy">
                        {selectedCompat && (
                          <span className={`ts-compat-badge tone-${selectedCompat.tone}`}>{selectedCompat.label}</span>
                        )}
                        <p>
                          {selected.code} · revision {selected.revision} · {formatTradingStrategyRule(selected)} ·{' '}
                          {selected.qty}주
                        </p>
                      </div>
                      {selectedConfirmedDaily && (
                        <p role="status">
                          확정 일봉 기반 계약 · {CONFIRMED_DAILY_CONTRACT_NOTICE}
                        </p>
                      )}
                      {selectedUnsupported && (
                        <p role="status">
                          이 전략은 KIS 모의 계약 대상이 아닙니다. {selectedBlockReason} 이 설정을 바탕으로 새 전략을
                          만들려면{' '}
                          <Link to="/strategies?environment=kis-paper#strategy-editor" state={studioDraftState}>
                            전략 스튜디오에서 이 설정으로 새 전략 만들기
                          </Link>
                          를 이용하세요.
                        </p>
                      )}
                    </>
                  )}
                  {mismatch && (
                    <p role="status">
                      {selected
                        ? `초안 revision ${terms.revision} · 현재 revision ${selected.revision}`
                        : strategies.length
                          ? '계약에 사용할 저장 전략을 선택하세요.'
                          : '저장된 KIS 전략이 없습니다.'}{' '}
                      <Link to="/strategies?environment=kis-paper">전략 스튜디오</Link>
                      {selected && (
                        <button type="button" onClick={() => edit({ ...terms, revision: selected.revision ?? 1 })}>
                          현재 revision 사용
                        </button>
                      )}
                    </p>
                  )}
                  {selected && !isBasicRealtimeSma(selected.rule, selected.overlay, selected.slow) ? (
                    <p className="muted">
                      다중 규칙·오버레이 전략은 기본 SMA 빠른 복사 대상이 아닙니다.{' '}
                      <Link to="/strategies?environment=kis-paper#strategy-editor" state={studioDraftState}>
                        전략 스튜디오에서 이 설정으로 새 전략 만들기
                      </Link>
                    </p>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="button secondary"
                        onClick={() =>
                          setNewStrategy(
                            newStrategy
                              ? null
                              : {
                                  name: selected ? selected.name + ' 복사' : '모의 교차 전략',
                                  code: selected?.code ?? '005930',
                                  qty: selected?.qty ?? 1,
                                  fast: selected?.fast ?? 2,
                                  slow: selected?.slow ?? 3,
                                },
                          )
                        }
                      >
                        {newStrategy ? '전략 입력 닫기' : '종목·수량·교차 주기로 새 전략 만들기'}
                      </button>
                      {newStrategy && (
                        <fieldset className="plan-fields">
                          <legend>새 KIS 전략</legend>
                          <label className="field">
                            전략 이름
                            <input
                              value={newStrategy.name}
                              onChange={e => setNewStrategy({ ...newStrategy, name: e.target.value })}
                            />
                          </label>
                          <label className="field">
                            전략 종목코드
                            <input
                              maxLength={6}
                              value={newStrategy.code}
                              onChange={e => setNewStrategy({ ...newStrategy, code: e.target.value })}
                            />
                          </label>
                          {(['qty', 'fast', 'slow'] as const).map((k, i) => (
                            <NumberField
                              key={k}
                              label={['신호당 수량 (주)', '단기 주기', '장기 주기'][i]}
                              value={newStrategy[k]}
                              min={[1, 2, 3][i]}
                              max={[10000, 60, 100][i]}
                              onChange={value => setNewStrategy({ ...newStrategy, [k]: value })}
                            />
                          ))}
                          <button
                            type="button"
                            className="button secondary"
                            onClick={async () => {
                              try {
                                const result = await act<{ id: string; revision: number }>('strategies', {
                                  ...newStrategy,
                                  environment: 'kis-paper',
                                });
                                edit({ ...terms, strategyId: result.id, revision: result.revision });
                                setNewStrategy(null);
                              } catch (e) {
                                setError(e instanceof Error ? e.message : '전략 저장 실패');
                              }
                            }}
                          >
                            정지 상태로 저장하고 선택
                          </button>
                        </fieldset>
                      )}
                    </>
                  )}
                  {(['startsAt', 'endsAt'] as const).map((field, i) => (
                    <label className="field" key={field}>
                      {i ? '종료' : '시작'} (KST)
                      <input
                        type="datetime-local"
                        required
                        value={kstFromIso(terms[field])}
                        onChange={e => edit({ ...terms, [field]: isoFromKstInput(e.target.value) })}
                      />
                    </label>
                  ))}
                </>
              )}
              {step === 1 && (
                <details>
                  <summary>실행 모드에서 복사한 설정 가져오기</summary>
                  <label className="field">
                    복사한 설정
                    <textarea value={importText} onChange={e => setImportText(e.target.value)} />
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      try {
                        const t = tradingTerms.parse(JSON.parse(importText));
                        if (t.kind !== kind) throw Error();
                        edit(t);
                        setCopied(t);
                        try {
                          sessionStorage.setItem(key + '-comparison', JSON.stringify({ base, terms: t }));
                        } catch {
                          /* Optional cache. */
                        }
                      } catch {
                        setError('이 화면에 맞는 설정 형식을 확인하세요.');
                      }
                    }}
                  >
                    입력에 반영
                  </button>
                  {copied && <span> 반영됨</span>}
                </details>
              )}
              {step === 2 && terms.kind === 'once' && (
                <>
                  <div className="ts-preset-box" role="group" aria-label="안전 프리셋 및 정책 복원">
                    <div className="ts-preset-row">
                      <button
                        type="button"
                        className="button secondary small-button"
                        onClick={() =>
                          edit({
                            ...terms,
                            code: '005930',
                            orderType: 'limit',
                            maxQty: 2,
                            maxAmount: 300000,
                            allowExistingHolding: true,
                            cancelProbe: false,
                            policy: {
                              ...defaultOncePolicy(terms.date),
                              priceMode: 'lower',
                              limitPrice: 136300,
                              consumeAt: 'validated',
                              observationSeconds: 600,
                            },
                          })
                        }
                      >
                        11월 19일 하한가 2주 예시 불러오기
                      </button>
                      <button
                        type="button"
                        className="button secondary small-button"
                        onClick={() =>
                          edit({
                            ...terms,
                            orderType: 'limit',
                            maxQty: 1,
                            maxAmount: 100000,
                            allowExistingHolding: false,
                            cancelProbe: false,
                            policy: {
                              ...defaultOncePolicy(terms.date),
                              side: 'buy',
                              priceMode: 'current',
                              limitPrice: undefined,
                            },
                          })
                        }
                      >
                        보수적 1주 현재가 (10만원)
                      </button>
                      <button
                        type="button"
                        className="button secondary small-button"
                        onClick={() =>
                          edit({
                            ...terms,
                            orderType: 'limit',
                            maxQty: 1,
                            maxAmount: 100000,
                            allowExistingHolding: false,
                            cancelProbe: false,
                            policy: {
                              ...defaultOncePolicy(terms.date),
                              side: 'buy',
                              priceMode: 'cappedCurrent',
                              limitPrice: 100000,
                            },
                          })
                        }
                      >
                        상한 지정 현재가 (1주·10만원)
                      </button>
                      <button
                        type="button"
                        className="button quiet small-button"
                        onClick={() => {
                          const resetPolicy = defaultOncePolicy(terms.date);
                          edit({
                            ...terms,
                            cancelProbe: terms.cancelProbe
                              ? validOncePolicy(resetPolicy, terms.orderType, terms.code, terms.maxAmount, true)
                              : false,
                            policy: resetPolicy,
                          });
                        }}
                      >
                        <RotateCcw size={12} aria-hidden="true" />
                        정책 기본값 복원
                      </button>
                    </div>
                    <small>
                      당시 단가 136,300원 · 합계 272,600원. 실행일의 실제 하한가를 확인하고 고정 단가를 수정하세요. 프리셋은
                      미저장 입력만 바꿉니다.
                    </small>
                  </div>
                  <NumberField
                    label="승인 최대 수량 (주)"
                    max={100000}
                    value={terms.maxQty}
                    onChange={maxQty => edit({ ...terms, maxQty })}
                  />
                  <NumberField
                    label="승인 주문대금 (원)"
                    max={100000000}
                    value={terms.maxAmount}
                    onChange={maxAmount => edit({ ...terms, maxAmount })}
                  />
                  <label className="check-row">
                    <input
                      type="checkbox"
                      disabled={terms.policy?.side === 'sell'}
                      checked={terms.allowExistingHolding}
                      onChange={e => edit({ ...terms, allowExistingHolding: e.target.checked })}
                    />
                    기존 보유 종목 매수 허용{terms.policy?.side === 'sell' && ' (매도 시 미적용)'}
                  </label>
                  <label className="check-row">
                    <input
                      type="checkbox"
                      disabled={
                        !terms.cancelProbe &&
                        !validOncePolicy(
                          terms.policy ?? defaultOncePolicy(terms.date),
                          terms.orderType,
                          terms.code,
                          terms.maxAmount,
                          true,
                        )
                      }
                      checked={terms.cancelProbe}
                      onChange={e => edit({ ...terms, cancelProbe: e.target.checked })}
                    />
                    승인 원주문 잔량 취소 1회 허용 (기존 두 종목·현재가 매수·승인액 20만원 이내)
                  </label>
                  <details className="plan-more" ref={policyRef}>
                    <summary>지정가·시간·응답 정책</summary>
                    <TradingPolicyFields terms={terms} edit={edit} validServerNow={validServerNow} />
                  </details>
                  <p className="muted">
                    {available ? (
                      <>
                        공통 수동 {state.paperManualMaxQty ?? DEFAULT_PAPER_MAX_QTY}주 · 주문당 {won(state.risk.maxOrder)}원 ·
                        종목별 {won(state.risk.maxPosition)}원.
                      </>
                    ) : (
                      '현재 공통 한도 미확인'
                    )}{' '}
                    <Link to={home + '/general'}>일반 한도 수정</Link>
                  </p>
                  <p>
                    시장가는 상한가 × 전체 수량으로 검사합니다. 하한가·시장가 주문의 잔량은 KIS 모의 앱에서 직접 취소하고
                    원장으로 대조하세요.
                  </p>
                </>
              )}
              {step === 2 && terms.kind === 'strategy' && (
                <>
                  <div className="ts-preset-box" role="group" aria-label="안전 프리셋 및 정책 복원">
                    <div className="ts-preset-row">
                      <button
                        type="button"
                        className="button secondary small-button"
                        onClick={() =>
                          edit({
                            ...terms,
                            policy: { ...(terms.policy ?? defaultStrategyPolicy()), quoteSeconds: 15, signalSeconds: 15 },
                          })
                        }
                      >
                        지연 재현용 시세·신호 15초 적용
                      </button>
                      <button
                        type="button"
                        className="button secondary small-button"
                        onClick={() =>
                          edit({
                            ...terms,
                            maxOrderAmount: 100000,
                            maxAttempts: 1,
                            maxTotalAmount: 100000,
                            sellPolicy: 'deny',
                          })
                        }
                      >
                        보수적 1회·10만원 매수 전용
                      </button>
                      <button
                        type="button"
                        className="button quiet small-button"
                        onClick={() => edit({ ...terms, policy: defaultStrategyPolicy() })}
                      >
                        <RotateCcw size={12} aria-hidden="true" />
                        정책 기본값 복원
                      </button>
                    </div>
                    <small>프리셋과 기본값 복원은 미저장 편집 상태만 변경하며 저장·고정·주문을 실행하지 않습니다.</small>
                  </div>
                  <NumberField
                    label="주문당 최대 금액 (원)"
                    value={terms.maxOrderAmount}
                    onChange={maxOrderAmount => edit({ ...terms, maxOrderAmount })}
                  />
                  <NumberField
                    label="총 전송 시도 횟수"
                    value={terms.maxAttempts}
                    onChange={maxAttempts => edit({ ...terms, maxAttempts })}
                  />
                  <NumberField
                    label="매수·매도 합산 한도 (원)"
                    value={terms.maxTotalAmount}
                    onChange={maxTotalAmount => edit({ ...terms, maxTotalAmount })}
                  />
                  <label className="field">
                    매도 범위
                    <select
                      value={terms.sellPolicy}
                      onChange={e => edit({ ...terms, sellPolicy: e.target.value as 'account' | 'deny' | 'contract' })}
                    >
                      <option value="deny">매수만</option>
                      <option value="account">기존 계좌 보유 포함</option>
                      <option value="contract">이 계약에서 체결된 순매수 수량만</option>
                    </select>
                  </label>
                  <details className="plan-more" ref={policyRef}>
                    <summary>주문 방식·신호·응답 정책</summary>
                    <TradingPolicyFields terms={terms} edit={edit} validServerNow={validServerNow} />
                  </details>
                  <p>
                    {selectedConfirmedDaily
                      ? '확정 일봉 신호가 없거나 규칙을 바꾸려면 전략 스튜디오에서 새 전략을 저장한 뒤 대상 단계에서 다시 선택하세요.'
                      : '교차 신호가 없으면 대상 단계에서 종목·수량·교차 주기를 바꾼 새 전략을 저장하고 선택하세요.'}
                  </p>
                </>
              )}
              {step === 3 && (
                <>
                  <div className={fixed ? 'plan-phase fixed' : 'plan-phase'}>
                    {fixed ? (
                      <>
                        <p role="status" tabIndex={-1} ref={fixedRef}>
                          고정 완료 · 실행 대기
                        </p>
                        <span>별도 서버를 이 고정 파일로 시작할 때 조건이 적용됩니다.</span>
                        <details>
                          <summary>다음 실행에 사용할 고정 파일</summary>
                          <p>
                            다음 서버의{' '}
                            <code>{kind === 'once' ? 'KIS_PAPER_APPROVAL_FILE' : 'KIS_STRATEGY_CONTRACT_FILE'}</code>에 일반
                            원장 폴더 기준의 파일을 지정하세요.
                          </p>
                          <code className="ts-fixed-path">{fixedFilePath}</code>
                          {fixedFilePath && (
                            <div className="ts-cmd-box">
                              <div className="ts-cmd-actions">
                                <button
                                  type="button"
                                  className="button secondary small-button"
                                  onClick={() => void handleCopyFixed(fixedFilePath, '고정 파일 경로')}
                                >
                                  <Copy size={12} aria-hidden="true" />
                                  고정 파일 경로 복사
                                </button>
                                <button
                                  type="button"
                                  className="button secondary small-button"
                                  onClick={() => void handleCopyFixed(fixedLaunchCommand, '기동 명령 예시')}
                                >
                                  <Copy size={12} aria-hidden="true" />
                                  기동 명령 예시 복사
                                </button>
                              </div>
                              <p className="ts-cmd-note">
                                <code>.local/</code>은 기본 일반 원장(<code>.local/workspace.sqlite</code>) 폴더 기준 예시
                                경로입니다. 별도 터미널·포트(<code>STOCK_PORT=&lt;포트&gt;</code>)에서 watch·개발 서버 없이
                                Infisical <code>dev /kis</code> 주입으로 <code>npm start</code>를 실행하세요(비밀값 0바이트 ·
                                브라우저 기동·주문 없음 · 전략 실행 시 <code>KIS_WS_APPROVAL_KEY</code> 등 실시간 접속키 환경
                                별도 필요).
                              </p>
                              <pre className="ts-cmd-block">
                                <code>{fixedLaunchPreview}</code>
                              </pre>
                              {fixCopyFeedback && (
                                <p className="ts-live-note" role="status" aria-live="polite">
                                  <Check size={13} aria-hidden="true" />
                                  {fixCopyFeedback}
                                </p>
                              )}
                            </div>
                          )}
                        </details>
                      </>
                    ) : (
                      <>
                        <p role="status">
                          {checking
                            ? '저장 결과 확인 중'
                            : saved
                              ? '초안 저장됨 · 고정 전'
                              : '편집 중 · 초안 재저장 필요'}
                        </p>
                        <span>
                          {checking
                            ? '원장 확인 후 고정 여부를 표시합니다.'
                            : saved
                              ? '고정하면 다음 실행용 파일이 만들어집니다. 주문과 전략은 시작되지 않습니다.'
                              : '한도·조건에서 저장한 뒤 다시 검토하세요.'}
                        </span>
                      </>
                    )}
                  </div>
                  {saved && initial?.symbol && (
                    <p>
                      저장 대상 {initial.symbol} ·{' '}
                      {savedConditions &&
                      !isBasicRealtimeSma(savedConditions.rule, savedConditions.overlay, savedConditions.slow)
                        ? formatTradingStrategyRule(savedConditions)
                        : `${initial.fast}/${initial.slow}`}{' '}
                      · {initial.qty}주
                    </p>
                  )}
                  {terms.kind === 'strategy' && !selectedUnsupported && reviewConfirmedDaily && (
                    <p role="status">
                      확정 일봉 기반 계약 · {CONFIRMED_DAILY_CONTRACT_NOTICE}
                    </p>
                  )}
                  {initial?.limits && (
                    <div className="plan-snapshot">
                      {saved && terms.kind === 'once' && (
                        <p>
                          <strong>적용 상한</strong> {Math.min(initial.limits.manualQty, terms.maxQty)}주 · 주문당{' '}
                          {won(Math.min(initial.limits.maxOrder, terms.maxAmount))}원
                        </p>
                      )}
                      <p>
                        저장 시 긴급정지 {initial.limits.halted ? '켜짐' : '꺼짐'} · 종목별 {won(initial.limits.maxPosition)}
                        원 · 일일 손실 {won(initial.limits.dailyLoss)}원
                      </p>
                      <details>
                        <summary>저장한 공통 한도</summary>
                        <p>
                          수동 {initial.limits.manualQty}주 · 주문당 {won(initial.limits.maxOrder)}원. 종목별 투자금과 KIS
                          가능수량은 전송 전에 다시 검사합니다.
                        </p>
                      </details>
                    </div>
                  )}
                  {!data.canFix && <p role="status">고정은 전용 파일을 만들 수 있는 일반 디스크 원장에서 가능합니다.</p>}
                  {limitsChanged && <p role="alert">공통 한도가 변경됐습니다. 한도·조건 단계에서 다시 저장하세요.</p>}
                  <Comparison
                    next={terms}
                    previous={previousTerms}
                    source={copied ? '복사한 실행 조건' : '이전 고정본'}
                    nextRuleSummary={nextRuleSummary}
                    previousRuleSummary={previousRuleSummary}
                  />
                </>
              )}
              <div className="button-row">
                {step > 1 && (
                  <button type="button" className="button secondary" onClick={() => goto(step - 1)}>
                    {step === 3 ? '한도·조건 수정' : '이전 단계'}
                  </button>
                )}
                {step === 3 && (
                  <button type="button" className="text-link" onClick={() => goto(1)}>
                    대상·기간 수정
                  </button>
                )}
                {(step < 3 || !initial?.fixed || !saved) && (
                  <button
                    className="button primary"
                    disabled={mismatch || selectedUnsupported || (step === 3 && (!data.canFix || !saved || limitsChanged))}
                  >
                    {['한도·조건으로', '초안 저장 및 검토', '다음 실행 고정'][step - 1]}
                  </button>
                )}
              </div>
            </fieldset>
          </form>
          {params.get('from') === 'paper' && (
            <Link
              className="button secondary"
              state={{ paperReturn: navigationState?.paperKey }}
              to={'/paper?code=' + encodeURIComponent(params.get('code') ?? '005930')}
            >
              주문 입력으로 돌아가기
            </Link>
          )}
        </Panel>

        <PreflightCard summary={preflight} />
      </div>
    </div>
  );
}

/**
 * `/settings/trading*` 매매 설정 5개 하위 뷰 통합 진입 컴포넌트.
 * - 목차 허브(`/settings/trading`): 4카드 실행 준비 건전성 HUD + 워크플로 카드 + 중단 조치 + 로컬 진단 백업
 * - 일반 한도(`/general`): 수량·금액 한도 + 논리 역전 주의 + 미고정 초안 연쇄 영향 예고(모바일 CTA 아래 배치)
 * - 한정 실행(`/once/1~3`) · 전략 계약(`/strategy/1~3`): 3단계 스테퍼 + 실시간 Pre-flight + 안전 프리셋 + Diff 비교 + 기동 명령 복사
 * - 전용 실행 원장 읽기 전용(`data.active`): 사용량 프로그레스 바 + JSON 복사 + 단일 textbox 불변식 + 진단 백업
 */
export function TradingSettings() {
  const { state, available, server, status, connection } = useWorkbench();
  const serverNow = useServerNow();
  const validServerNow = getValidServerNow(serverNow);
  const loc = useLocation();
  const [params] = useSearchParams();
  const riskReturn = params.get('env') === 'kis' ? '/risk?env=kis' : '/risk';
  const [, , , section, stage, ...extra] = loc.pathname.split('/');
  const [data, setData] = useState<TradingSettingsData | null>(null);
  const [failed, setFailed] = useState(false);
  const [checking, setChecking] = useState(false);
  const loadSequence = useRef(0);
  const [copy, setCopy] = useState(false);
  const [refreshKey, refresh] = useState(0);

  const [helpOpen, setHelpOpen] = useState(false);
  const helpPanelId = useId();
  const helpToggleRef = useRef<HTMLButtonElement>(null);
  const [diagnosticFeedback, setDiagnosticFeedback] = useState('');
  const [activeCopyFeedback, setActiveCopyFeedback] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const seq = ++loadSequence.current;
    setFailed(false);
    fetch('/api/trading-settings', { signal: controller.signal })
      .then(r => {
        if (!r.ok) throw Error();
        return r.json();
      })
      .then(v => {
        if (!controller.signal.aborted && seq === loadSequence.current) {
          setData(v);
          setChecking(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted && seq === loadSequence.current) {
          setFailed(true);
          setChecking(false);
          setData(null);
        }
      });
    return () => controller.abort();
  }, [server?.instanceId, refreshKey, section]);

  useEffect(() => {
    if (!diagnosticFeedback) return;
    const timer = window.setTimeout(() => setDiagnosticFeedback(''), 5000);
    return () => window.clearTimeout(timer);
  }, [diagnosticFeedback]);

  useEffect(() => {
    if (!activeCopyFeedback) return;
    const timer = window.setTimeout(() => setActiveCopyFeedback(''), 4000);
    return () => window.clearTimeout(timer);
  }, [activeCopyFeedback]);

  const update = (plan: PlanRecord) => {
    loadSequence.current++;
    setChecking(false);
    setData(old => old && { ...old, plans: { ...old.plans, [plan.draft.terms.kind]: plan } });
  };

  function closeHelp() {
    setHelpOpen(false);
    helpToggleRef.current?.focus();
  }

  const hasObservedSnapshot = Boolean(
    server ||
      status.lastSuccessAt !== null ||
      status.observedAt !== null ||
      connection.status.lastSuccessAt !== null ||
      connection.status.observedAt !== null,
  );
  const autopilotSummary = available ? summarizeAutopilotLimits(readAutopilotSnapshot(state)) : null;

  function currentViewKind(): 'menu' | 'general' | 'once' | 'strategy' | 'active' {
    if (data?.active) return 'active';
    if (section === 'general' || section === 'once' || section === 'strategy') return section;
    return 'menu';
  }

  function handleDownloadDiagnosticJson() {
    const stamp = formatServerFileStamp(validServerNow);
    const filename = `gon-stock03-trading-settings-diagnostic-${stamp}.json`;
    const payload = buildTradingDiagnosticPayload({
      available,
      hasObservedSnapshot,
      validServerNow,
      state,
      data,
      dataLoadFailed: failed,
      server,
      view: currentViewKind(),
    });
    downloadLocalFile(filename, `${JSON.stringify(payload, null, 2)}\n`, 'application/json;charset=utf-8');
    setDiagnosticFeedback(`진단 JSON(${filename})을 로컬로 내려받았습니다. 비밀값 0바이트 · 외부 전송 없음.`);
  }

  async function handleCopyDiagnosticMarkdown() {
    const payload = buildTradingDiagnosticPayload({
      available,
      hasObservedSnapshot,
      validServerNow,
      state,
      data,
      dataLoadFailed: failed,
      server,
      view: currentViewKind(),
    });
    const md = buildTradingDiagnosticMarkdown(payload);
    const ok = await copyTextSafely(md);
    setDiagnosticFeedback(
      ok
        ? 'Markdown 진단 요약을 클립보드에 복사했습니다. 비밀값 0바이트.'
        : '클립보드 복사에 실패했습니다. 브라우저 권한을 확인하거나 진단 JSON 다운로드를 이용하세요.',
    );
  }

  if (loc.pathname.endsWith('/'))
    return <Navigate replace to={loc.pathname.replace(/\/+$/, '') + loc.search + loc.hash} state={loc.state} />;

  if (failed)
    return (
      <div className="ts-shell">
        <TradingToolsBar
          quickNav={[
            { type: 'hash', hash: '#ts-failed-backup', label: '진단 백업' },
            { type: 'route', to: '/settings', label: '연결·설정' },
            { type: 'route', to: '/data', label: '데이터 상태' },
          ]}
          helpOpen={helpOpen}
          helpPanelId={helpPanelId}
          helpToggleRef={helpToggleRef}
          onToggleHelp={() => setHelpOpen(v => !v)}
          onCloseHelp={closeHelp}
        />
        <div role="alert">
          매매 설정 조회 실패 <button onClick={() => refresh(n => n + 1)}>다시 조회</button>
        </div>
        <DiagnosticBackupSection
          id="ts-failed-backup"
          onDownloadJson={handleDownloadDiagnosticJson}
          onCopyMarkdown={() => void handleCopyDiagnosticMarkdown()}
          feedback={diagnosticFeedback}
        />
      </div>
    );

  if (!data)
    return (
      <div className="ts-shell">
        <TradingToolsBar
          quickNav={[
            { type: 'route', to: '/settings', label: '연결·설정' },
            { type: 'route', to: '/data', label: '데이터 상태' },
          ]}
          helpOpen={helpOpen}
          helpPanelId={helpPanelId}
          helpToggleRef={helpToggleRef}
          onToggleHelp={() => setHelpOpen(v => !v)}
          onCloseHelp={closeHelp}
        />
        <p role="status">매매 설정 조회 중</p>
      </div>
    );

  if (
    extra.length ||
    (section && !Object.hasOwn(titles, section)) ||
    (stage && (!['1', '2', '3'].includes(stage) || section === 'general'))
  )
    return <Navigate replace to={home} />;

  if (!data.active && (section === 'once' || section === 'strategy') && stage === '3' && !data.plans[section])
    return <Navigate replace to={home + '/' + section + '/1' + loc.search} state={loc.state} />;

  // 1) 전용 실행 원장 읽기 전용 뷰 (`data.active`)
  if (data.active) {
    const active = data.active;
    const activeStrategyId = active.kind === 'strategy' ? active.strategyId : undefined;
    const activeStrategy = activeStrategyId
      ? state.strategies.find(s => s.id === activeStrategyId && s.environment === 'kis-paper')
      : undefined;
    const activeRuleSummary = activeStrategy ? formatTradingStrategyRule(activeStrategy) : undefined;
    const activeConfirmedDaily = Boolean(activeStrategy && isKisConfirmedDaily(activeStrategy));
    const activeJson = JSON.stringify(active);

    const attemptPct =
      data.usage && active.kind === 'strategy' && active.maxAttempts > 0
        ? Math.max(0, Math.min(100, Math.round((data.usage.attempts / active.maxAttempts) * 100)))
        : null;
    const amountPct =
      data.usage && active.kind === 'strategy' && active.maxTotalAmount > 0
        ? Math.max(0, Math.min(100, Math.round((data.usage.amount / active.maxTotalAmount) * 100)))
        : null;

    async function handleCopyActiveJson() {
      const ok = await copyTextSafely(activeJson);
      setActiveCopyFeedback(
        ok
          ? '다음 실행용 설정 JSON을 클립보드에 복사했습니다.'
          : '클립보드 복사에 실패했습니다. 다음 실행용 설정 보기를 펼쳐 직접 복사하세요.',
      );
    }

    return (
      <div className="ts-shell">
        <TradingToolsBar
          quickNav={[
            { type: 'hash', hash: '#ts-active-summary', label: '실행 조건' },
            { type: 'hash', hash: '#ts-active-backup', label: '진단 백업' },
            { type: 'route', to: '/data', label: '데이터 상태' },
          ]}
          helpOpen={helpOpen}
          helpPanelId={helpPanelId}
          helpToggleRef={helpToggleRef}
          onToggleHelp={() => setHelpOpen(v => !v)}
          onCloseHelp={closeHelp}
        />

        <div id="ts-active-summary" className="ts-anchor" tabIndex={-1}>
          <Panel
            title="현재 실행 조건"
            className="ts-active-panel"
            action={<span className="ts-mode-badge">전용 원장</span>}
          >
            <p className="ts-readonly-lead">전용 실행 원장 · 읽기 전용</p>
            {activeConfirmedDaily && (
              <p className="muted">확정 일봉 기반 계약 · {CONFIRMED_DAILY_CONTRACT_NOTICE}</p>
            )}
            {active.kind === 'once' && !active.policy && (
              <p className="muted">
                {active.orderType === 'limit'
                  ? '지정가는 재조회 현재가와 일치해야 합니다.'
                  : '시장가는 삼성전자 1주 상한가 기준으로 검사합니다.'}
              </p>
            )}
            <div className="ts-active-links">
              {params.get('from') === 'paper' && (
                <Link
                  className="text-link"
                  state={{ paperReturn: loc.state?.paperKey }}
                  to={'/paper?code=' + encodeURIComponent(params.get('code') ?? '005930')}
                >
                  주문 입력으로 돌아가기
                </Link>
              )}
              {params.get('from') === 'risk' && (
                <Link className="text-link" to={riskReturn}>
                  위험관리로 돌아가기
                </Link>
              )}
            </div>
            <dl className="ts-active-dl">
              {description(active, activeRuleSummary).map(([k, v]) => (
                <div className="check-row" key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
            {data.usage && (
              <div className="ts-usage-box" role="group" aria-label="전용 원장 누적 사용량">
                <p>
                  사용 {data.usage.attempts}회 · {won(data.usage.amount)}원
                </p>
                {attemptPct !== null && amountPct !== null && active.kind === 'strategy' && (
                  <div className="ts-usage-bars">
                    <div className="ts-usage-meter">
                      <div className="ts-usage-meter-head">
                        <span>시도 횟수</span>
                        <span>
                          {data.usage.attempts} / {active.maxAttempts}회 ({attemptPct}%)
                        </span>
                      </div>
                      <div
                        className="ts-meter-track"
                        role="progressbar"
                        aria-label="전송 시도 사용률"
                        aria-valuenow={attemptPct}
                        aria-valuemin={0}
                        aria-valuemax={100}
                      >
                        <div
                          className={`ts-meter-fill ${attemptPct >= 80 ? 'warn' : 'safe'}`}
                          style={{ width: `${attemptPct}%` }}
                        />
                      </div>
                    </div>
                    <div className="ts-usage-meter">
                      <div className="ts-usage-meter-head">
                        <span>누적 금액</span>
                        <span>
                          {won(data.usage.amount)}원 / {won(active.maxTotalAmount)}원 ({amountPct}%)
                        </span>
                      </div>
                      <div
                        className="ts-meter-track"
                        role="progressbar"
                        aria-label="누적 금액 사용률"
                        aria-valuenow={amountPct}
                        aria-valuemin={0}
                        aria-valuemax={100}
                      >
                        <div
                          className={`ts-meter-fill ${amountPct >= 80 ? 'warn' : 'safe'}`}
                          style={{ width: `${amountPct}%` }}
                        />
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
            <div className="button-row ts-active-actions">
              <button type="button" className="button secondary" aria-expanded={copy} onClick={() => setCopy(v => !v)}>
                다음 실행용 설정 보기
              </button>
              <button type="button" className="button secondary" onClick={() => void handleCopyActiveJson()}>
                <Copy size={13} aria-hidden="true" />
                설정 JSON 복사
              </button>
            </div>
            {activeCopyFeedback && (
              <p className="ts-live-note" role="status" aria-live="polite">
                <Check size={13} aria-hidden="true" />
                {activeCopyFeedback}
              </p>
            )}
            {copy && (
              <label className="field ts-active-textarea">
                일반 앱의 대상 단계에서 가져올 설정
                <textarea readOnly value={activeJson} onFocus={e => e.target.select()} />
              </label>
            )}
          </Panel>
        </div>

        <DiagnosticBackupSection
          id="ts-active-backup"
          onDownloadJson={handleDownloadDiagnosticJson}
          onCopyMarkdown={() => void handleCopyDiagnosticMarkdown()}
          feedback={diagnosticFeedback}
        />
      </div>
    );
  }

  // 2) 목차 허브 (`/settings/trading`)
  if (!section) {
    const inversions = available ? evaluateRiskLimitWarnings(state.risk) : [];
    const stratSummary = available ? summarizeKisStrategies(state.strategies) : null;
    const onceDraft = data.plans.once?.draft;
    const stratDraft = data.plans.strategy?.draft;
    const currentLimitsJson = available ? JSON.stringify(planLimits(state)) : null;
    const onceDrift =
      available && Boolean(onceDraft && !onceDraft.fixed && currentLimitsJson !== JSON.stringify(onceDraft.limits));
    const stratDrift =
      available && Boolean(stratDraft && !stratDraft.fixed && currentLimitsJson !== JSON.stringify(stratDraft.limits));
    const anyDrift = onceDrift || stratDrift;
    const anyPlan = Boolean(onceDraft || stratDraft);
    const anyFixed = Boolean(onceDraft?.fixed || stratDraft?.fixed);

    const hud1Tone = !available ? 'neutral' : state.risk.halted ? 'danger' : inversions.length > 0 ? 'warn' : 'ok';
    const hud2Tone = data.canFix ? 'ok' : 'warn';
    const hud3Tone = !available || !stratSummary
      ? 'neutral'
      : stratSummary.blocked > 0
        ? 'warn'
        : stratSummary.total > 0
          ? 'ok'
          : 'neutral';
    const hud4Tone = !available && anyPlan
      ? 'neutral'
      : anyDrift
        ? 'warn'
        : anyFixed
          ? 'ok'
          : 'neutral';

    const onceHudLabel = !onceDraft ? '없음' : onceDraft.fixed ? '고정 완료' : onceDrift ? '초안(한도 변경)' : '초안 저장';
    const stratHudLabel = !stratDraft
      ? '없음'
      : stratDraft.fixed
        ? '고정 완료'
        : stratDrift
          ? '초안(한도 변경)'
          : '초안 저장';

    return (
      <div className="ts-shell">
        <TradingToolsBar
          quickNav={[
            { type: 'hash', hash: '#ts-hud', label: '건전성 HUD' },
            ...(autopilotSummary ? [{ type: 'hash' as const, hash: '#ts-hub-autopilot', label: '자율 한도' }] : []),
            { type: 'hash', hash: '#ts-workflows', label: '설정 메뉴' },
            { type: 'hash', hash: '#ts-troubleshoot', label: '중단·백업' },
            { type: 'route', to: '/data', label: '데이터 상태' },
          ]}
          helpOpen={helpOpen}
          helpPanelId={helpPanelId}
          helpToggleRef={helpToggleRef}
          onToggleHelp={() => setHelpOpen(v => !v)}
          onCloseHelp={closeHelp}
        />

        <section id="ts-hud" className="ts-hud ts-anchor" aria-label="매매 설정 실행 준비 건전성 요약" tabIndex={-1}>
          <article className={`ts-hud-card tone-${hud1Tone}`} aria-label="공통 한도·긴급정지 게이트 카드">
            <div className="ts-hud-label">공통 한도 · 긴급정지 게이트</div>
            <strong className="ts-hud-value">
              {!available
                ? '미확인'
                : state.risk.halted
                  ? '긴급정지 켜짐'
                  : inversions.length > 0
                    ? '한도 역전 주의'
                    : '긴급정지 꺼짐'}
            </strong>
            <p className="ts-hud-sub">
              {!available
                ? '로컬 서버 미확인 · 한도·긴급정지 상태 확인 대기'
                : `수동 ${state.paperManualMaxQty ?? DEFAULT_PAPER_MAX_QTY}주 · 1회 ${won(state.risk.maxOrder)}원 · 종목별 ${won(state.risk.maxPosition)}원 · 손실 ${won(state.risk.dailyLoss)}원`}
            </p>
          </article>

          <article className={`ts-hud-card tone-${hud2Tone}`} aria-label="원장 모드·고정 가능 여부 카드">
            <div className="ts-hud-label">원장 모드 · 고정 가능 여부</div>
            <strong className="ts-hud-value">
              {data.canFix ? '일반 디스크 원장 · 고정 가능' : '인메모리 원장 · 고정 제한'}
            </strong>
            <p className="ts-hud-sub">
              {data.canFix
                ? '전용 실행 파일·원장(trading-runs) 생성 가능'
                : '초안 저장·검토만 가능 · 디스크 원장 필요'}
            </p>
          </article>

          <article className={`ts-hud-card tone-${hud3Tone}`} aria-label="저장 KIS 전략 호환 분포 카드">
            <div className="ts-hud-label">저장 KIS 전략 호환 분포</div>
            <strong className="ts-hud-value">
              {!available || !stratSummary
                ? '미확인'
                : stratSummary.total === 0
                  ? '저장 KIS 전략 0개'
                  : `총 ${stratSummary.total}개 (지원 ${stratSummary.realtimeSma + stratSummary.confirmedDaily} · 차단 ${stratSummary.blocked})`}
            </strong>
            <p className="ts-hud-sub">
              {!available || !stratSummary
                ? '로컬 서버 미확인 · 전략 분포 확인 대기'
                : `실시간 SMA ${stratSummary.realtimeSma} · 확정 일봉 ${stratSummary.confirmedDaily} · KIS 차단 ${stratSummary.blocked}`}
            </p>
          </article>

          <article className={`ts-hud-card tone-${hud4Tone}`} aria-label="초안·고정본·한도 드리프트 현황 카드">
            <div className="ts-hud-label">초안 · 고정본 · 한도 드리프트</div>
            <strong className="ts-hud-value">
              {!available && anyPlan
                ? '한도 드리프트 미확인'
                : anyDrift
                  ? '한도 변경 · 재저장 필요'
                  : anyFixed
                    ? '고정본 실행 대기'
                    : anyPlan
                      ? '미고정 초안 보유'
                      : '준비된 초안 없음'}
            </strong>
            <p className="ts-hud-sub">
              한정 실행 {onceHudLabel} · 전략 계약 {stratHudLabel}
            </p>
          </article>
        </section>

        {autopilotSummary && (
          <AutopilotLimitsSummaryCard
            id="ts-hub-autopilot"
            summary={autopilotSummary}
            policyLink={buildAutopilotPolicyLink(autopilotSummary.policyHref, {
              from: params.get('from'),
              code: params.get('code'),
              paperKey: loc.state?.paperKey,
            })}
          />
        )}

        <div id="ts-workflows" className="plan-menu ts-anchor" tabIndex={-1}>
          {(['general', 'once', 'strategy'] as const).map((k, i) => {
            const Icon = [SlidersHorizontal, ClipboardList, Workflow][i];
            const plan = k === 'general' ? null : data.plans[k]?.draft;
            const destination = plan ? k + '/3' : k;
            const planStrategyId = plan?.terms.kind === 'strategy' ? plan.terms.strategyId : undefined;
            const planStrategy = planStrategyId
              ? state.strategies.find(s => s.id === planStrategyId && s.environment === 'kis-paper')
              : undefined;
            const planConditions = snapshotStrategyConditions(plan ?? undefined, planStrategy);
            const planRuleSummary = planConditions ? formatTradingStrategyRule(planConditions) : '';
            const cardDrift = k === 'once' ? onceDrift : k === 'strategy' ? stratDrift : false;
            const cardBadge =
              k === 'general'
                ? !available
                  ? { text: '미확인', tone: 'neutral' }
                  : state.risk.halted
                    ? { text: '긴급정지', tone: 'danger' }
                    : { text: '즉시 적용', tone: 'ok' }
                : cardDrift
                  ? { text: '재저장 필요', tone: 'warn' }
                  : plan?.fixed
                    ? { text: '고정 완료', tone: 'ok' }
                    : plan
                      ? { text: '초안 저장', tone: 'info' }
                      : { text: '미준비', tone: 'neutral' };

            return (
              <Link className={`panel plan-link ts-workflow-card tone-${cardBadge.tone}`} key={k} to={home + '/' + destination}>
                <span className="ts-workflow-icon" aria-hidden="true">
                  <Icon size={20} />
                </span>
                <span className="ts-workflow-body">
                  <span className="ts-workflow-title">
                    <strong>{titles[k]}</strong>
                    <span className={`ts-card-badge tone-${cardBadge.tone}`}>{cardBadge.text}</span>
                  </span>
                  <small>
                    {k === 'general'
                      ? available
                        ? `저장 즉시 적용 · 수동 ${state.paperManualMaxQty ?? DEFAULT_PAPER_MAX_QTY}주 · 주문당 ${won(state.risk.maxOrder)}원`
                        : '현재 한도 미확인'
                      : `${plan?.fixed ? '고정 완료 · 실행 대기' : plan ? '저장된 초안 · 고정 전' : '초안 없음'} · ${plan?.terms.kind === 'once' ? plan.terms.code + ' · ' + plan.terms.maxQty + '주 · ' + won(plan.terms.maxAmount) + '원' : plan?.terms.kind === 'strategy' ? (planRuleSummary ? planRuleSummary + ' · ' : '') + plan.terms.maxAttempts + '회 · 합산 ' + won(plan.terms.maxTotalAmount) + '원' : '다음 실행 조건 준비'}`}
                  </small>
                </span>
                <ChevronRight size={18} aria-hidden="true" />
              </Link>
            );
          })}
        </div>

        <div id="ts-troubleshoot" className="ts-bottom-stack ts-anchor" tabIndex={-1}>
          <details className="panel ts-troubleshoot-details">
            <summary>테스트 중단 사유와 조치</summary>
            <div className="ts-troubleshoot-body">
              <p>
                가격·수량·금액·시간창은 다음 한정 실행에서, 신호 만료·재연결 소진은 다음 전략 계약에서 변경하세요. 고정은
                새 원장에 조건만 저장합니다.
              </p>
              <p>
                거래정지·미수 없는 매수 가능수량·계좌 매도 가능수량은 KIS가 결정합니다. 인증과 잔고는{' '}
                <Link to="/settings">연결 설정</Link>, 긴급정지는 <Link to="/risk">위험관리</Link>, 불명 주문과 체결·잔량은{' '}
                <Link to="/paper">모의 주문</Link>, 종목 마스터·확정 일봉 커버리지는{' '}
                <Link to="/data">데이터 상태(/data)</Link>에서 확인하세요.
              </p>
              <p>
                부분체결은 증권사의 체결 결과입니다. 실증에는 같은 주문의 일부 체결·양수 잔량, 잔량 취소 시도, 최종
                체결·취소확인·잔량 기록이 필요합니다.
              </p>
              <div className="ts-troubleshoot-grid">
                <div>
                  <strong>공통 한도 변경 후 고정 차단</strong>
                  <span>2단계(한도·조건)에서 초안을 다시 저장해 최신 한도 스냅샷을 맞추세요.</span>
                </div>
                <div>
                  <strong>확정 일봉 불일치·마스터 만료</strong>
                  <span>
                    <Link className="text-link" to="/data">
                      데이터 상태(/data) ↗
                    </Link>
                    에서 마스터와 직전 개장일 검증 일봉을 갱신한 뒤 새로 고정하세요.
                  </span>
                </div>
              </div>
            </div>
          </details>

          <DiagnosticBackupSection
            onDownloadJson={handleDownloadDiagnosticJson}
            onCopyMarkdown={() => void handleCopyDiagnosticMarkdown()}
            feedback={diagnosticFeedback}
          />
        </div>
      </div>
    );
  }

  // 3) 하위 섹션 (`/general`, `/once/[1|2|3]`, `/strategy/[1|2|3]`)
  const from = params.get('from');
  const code = params.get('code') ?? '005930';
  const cascade = section === 'general' ? evaluateGeneralLimitCascade(data.plans, state, available) : null;
  const currentStep = Number(stage ?? 1);

  const subQuickNav: QuickNavItem[] =
    section === 'general'
      ? [
          { type: 'route', to: home, label: '← 매매 설정 목차' },
          { type: 'hash', hash: '#ts-general-qty', label: '수량 한도' },
          { type: 'hash', hash: '#ts-general-risk', label: '금액 한도' },
          ...(autopilotSummary ? [{ type: 'hash' as const, hash: '#ts-general-autopilot', label: '자율 한도' }] : []),
          ...(cascade?.hasUnfixedDraft ? [{ type: 'hash' as const, hash: '#ts-general-cascade', label: '초안 영향' }] : []),
        ]
      : [
          { type: 'route', to: home, label: '← 매매 설정 목차' },
          { type: 'hash', hash: '#ts-stepper', label: '진행 단계' },
          { type: 'hash', hash: '#ts-preflight', label: '사전 점검' },
          ...(currentStep === 3 ? [{ type: 'hash' as const, hash: '#ts-comparison', label: '변경 비교' }] : []),
          { type: 'route', to: '/data', label: '데이터 상태' },
        ];

  return (
    <div className="ts-shell">
      <TradingToolsBar
        quickNav={subQuickNav}
        helpOpen={helpOpen}
        helpPanelId={helpPanelId}
        helpToggleRef={helpToggleRef}
        onToggleHelp={() => setHelpOpen(v => !v)}
        onCloseHelp={closeHelp}
      />

      <div className="plan-page">
        {section === 'general' ? (
          <>
            <div id="ts-general-qty" className="ts-anchor" tabIndex={-1}>
              <PaperQuantitySetting saved={state.paperManualMaxQty ?? DEFAULT_PAPER_MAX_QTY} />
            </div>
            {from === 'paper' && (
              <Link
                className="button secondary plan-return"
                state={{ paperReturn: loc.state?.paperKey }}
                to={'/paper?code=' + encodeURIComponent(code)}
              >
                주문 입력으로 돌아가기
              </Link>
            )}
            <div id="ts-general-risk" className="ts-anchor" tabIndex={-1}>
              <RiskLimitSettings />
            </div>
            {from === 'risk' && (
              <Link className="button secondary" to={riskReturn}>
                위험관리로 돌아가기
              </Link>
            )}
            {autopilotSummary && (
              <AutopilotLimitsSummaryCard
                id="ts-general-autopilot"
                summary={autopilotSummary}
                policyLink={buildAutopilotPolicyLink(autopilotSummary.policyHref, {
                  from,
                  code,
                  paperKey: loc.state?.paperKey,
                })}
              />
            )}
            {cascade?.hasUnfixedDraft && (
              <section
                id="ts-general-cascade"
                className="panel ts-cascade-notice ts-anchor"
                role="status"
                aria-label="미고정 초안 연쇄 영향 안내"
                tabIndex={-1}
              >
                <h3>미고정 초안 연쇄 영향 예고</h3>
                <p>
                  현재 고정 전 초안(
                  {cascade.unfixedKinds.map(k => titles[k]).join(', ')})이 있습니다. 일반 수량·금액 한도를 저장하면 초안
                  스냅샷 불일치(<code>limitsChanged</code>)가 발생하므로 2단계(<strong>한도·조건</strong>)에서 초안을 다시
                  저장한 뒤 3단계에서 고정해야 합니다.
                </p>
                {cascade.driftedKinds.length > 0 && (
                  <p className="ts-cascade-drift">
                    이미 공통 한도와 달라진 미고정 초안: {cascade.driftedKinds.map(k => titles[k]).join(', ')} — 재저장이
                    필요합니다.
                  </p>
                )}
                <div className="ts-cascade-links">
                  {cascade.unfixedKinds.map(k => (
                    <Link key={k} className="text-link" to={`${home}/${k}/2`}>
                      {titles[k]} 2단계로 이동 ↗
                    </Link>
                  ))}
                </div>
              </section>
            )}
          </>
        ) : (
          <Editor
            key={section === 'strategy' ? section + ':' + (params.get('strategy') ?? '') : section}
            kind={section as PlanKind}
            step={currentStep}
            data={data}
            update={update}
            checking={checking}
            refresh={() => {
              setChecking(true);
              refresh(n => n + 1);
            }}
          />
        )}
      </div>
    </div>
  );
}
