/**
 * 쉬운 전략(`/strategies-easy`) 2단계 확인 모달.
 * - 전략 켜기/끄기(`POST /api/strategies/toggle`) 및 모의 계좌 추가(`POST /api/strategies`) 전
 *   환경·종목·영향·모의 전용 안전 주의사항을 한 번 더 확인받는다.
 * - `Escape` 닫기, 배경 클릭 닫기, 포커스 관리, `role="dialog"`, `aria-modal="true"`를 준수한다.
 */
import { useEffect, useId, useRef, type RefObject } from 'react';
import { AlertTriangle, CheckCircle2, Power, ShieldCheck, X } from 'lucide-react';
import type { StrategyEnvironment } from '../../pages/research-rule-form';
import { formatKoreanMoney } from './easy-strategy-model';
import type { EasyThreeLineExplanation } from './easy-strategy-translator';

export type EasyConfirmRequest =
  | {
      kind: 'toggle';
      strategyId: string;
      strategyName: string;
      environment: StrategyEnvironment;
      currentActive: boolean;
      instrumentLabel: string;
    }
  | {
      kind: 'register';
      strategyName: string;
      environment: StrategyEnvironment;
      instrumentLabel: string;
      code: string;
      qty: number;
      principalManwon: number;
      estimatedSliceWon: number | null;
      priceExceedsSliceWarning?: string | null;
      threeLines: EasyThreeLineExplanation;
      payload: Record<string, unknown>;
    };

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

function getVisibleFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    el => el.getClientRects().length > 0 && !el.hasAttribute('aria-hidden'),
  );
}

/**
 * 모달이 닫힐 때 원래 트리거가 DOM에서 제거되었거나 비활성(`disabled`/`aria-disabled`) 상태이면
 * 상단 안내 배너 또는 안전 영역으로 포커스를 폴백 이동시킨다.
 */
function restoreModalFocusSafely(
  previousEl: HTMLElement | null,
  fallbackTargets: readonly (RefObject<HTMLElement | null> | undefined)[],
) {
  const canFocusPrevious = Boolean(
    previousEl &&
      previousEl.isConnected &&
      !('disabled' in previousEl && (previousEl as HTMLButtonElement).disabled) &&
      previousEl.getAttribute('aria-disabled') !== 'true' &&
      previousEl.getClientRects().length > 0,
  );
  if (canFocusPrevious && previousEl) {
    previousEl.focus();
    return;
  }
  for (const ref of fallbackTargets) {
    const el = ref?.current;
    if (el && el.isConnected) {
      el.focus();
      return;
    }
  }
  const mainEl = document.getElementById('main');
  if (mainEl) mainEl.focus();
}

export function EasyConfirmModal({
  request,
  riskHalted,
  submitting,
  errorText,
  onCancel,
  onConfirm,
  fallbackFocusRef,
  secondaryFallbackFocusRef,
}: {
  request: EasyConfirmRequest | null;
  riskHalted: boolean;
  submitting: boolean;
  errorText: string | null;
  onCancel: () => void;
  onConfirm: () => void;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  secondaryFallbackFocusRef?: RefObject<HTMLElement | null>;
}) {
  const titleId = useId();
  const descId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCancelRef = useRef(onCancel);
  const submittingRef = useRef(submitting);
  const fallbackRef = useRef(fallbackFocusRef);
  const secondaryFallbackRef = useRef(secondaryFallbackFocusRef);
  onCancelRef.current = onCancel;
  submittingRef.current = submitting;
  fallbackRef.current = fallbackFocusRef;
  secondaryFallbackRef.current = secondaryFallbackFocusRef;

  const isOpen = request !== null;

  useEffect(() => {
    if (!isOpen) return;
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    cancelButtonRef.current?.focus();

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !submittingRef.current) {
        event.preventDefault();
        onCancelRef.current();
        return;
      }
      if (event.key === 'Tab' && dialogRef.current) {
        const focusables = getVisibleFocusableElements(dialogRef.current);
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement as HTMLElement | null;
        if (event.shiftKey) {
          if (!active || active === first || !dialogRef.current.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !dialogRef.current.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      restoreModalFocusSafely(previousFocusRef.current, [
        fallbackRef.current,
        secondaryFallbackRef.current,
      ]);
    };
  }, [isOpen]);

  if (!request) return null;

  const envLabel = request.environment === 'kis-paper' ? 'KIS 모의계좌' : '연습용 DEMO';
  const isToggle = request.kind === 'toggle';
  const nextActive = isToggle ? !request.currentActive : false;

  return (
    <div
      className="easy-modal-backdrop"
      data-testid="easy-confirm-backdrop"
      onClick={event => {
        if (event.target === event.currentTarget && !submitting) {
          onCancel();
        }
      }}
    >
      <div
        ref={dialogRef}
        className="easy-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        data-testid="easy-confirm-modal"
      >
        <div className="easy-modal-head">
          <div className="easy-modal-title-wrap">
            <span className="easy-modal-icon" aria-hidden="true">
              {isToggle ? <Power size={18} /> : <CheckCircle2 size={18} />}
            </span>
            <div>
              <span className="eyebrow">2단계 안전 확인</span>
              <h3 id={titleId}>
                {isToggle
                  ? nextActive
                    ? '이 전략을 켤까요?'
                    : '이 전략을 끌까요?'
                  : `${envLabel}에 이 전략을 추가할까요?`}
              </h3>
            </div>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="확인 창 닫기"
            disabled={submitting}
            onClick={onCancel}
          >
            <X size={18} />
          </button>
        </div>

        <div id={descId} className="easy-modal-body">
          <dl className="easy-confirm-facts">
            <div>
              <dt>전략 이름</dt>
              <dd>{request.strategyName}</dd>
            </div>
            <div>
              <dt>적용 환경</dt>
              <dd>{envLabel} (모의 전용)</dd>
            </div>
            <div>
              <dt>대상 종목</dt>
              <dd>{request.instrumentLabel}</dd>
            </div>
            {isToggle ? (
              <div>
                <dt>변경 내용</dt>
                <dd>
                  {request.currentActive ? '실행 중 → 꺼짐(대기)' : '꺼짐(대기) → 실행 중'}
                </dd>
              </div>
            ) : (
              <div>
                <dt>1회 기준 수량 · 원금</dt>
                <dd>
                  {request.qty.toLocaleString('ko-KR')}주 (시뮬레이터 원금{' '}
                  {formatKoreanMoney(request.principalManwon * 10_000)} 기준
                  {request.estimatedSliceWon !== null
                    ? ` · 약 ${formatKoreanMoney(request.estimatedSliceWon)}`
                    : ''}
                  )
                </dd>
              </div>
            )}
          </dl>

          {isToggle ? (
            <div className="easy-confirm-impact">
              <strong>변경 시 영향</strong>
              <p>
                {nextActive
                  ? '전략을 켜면 연습용 DEMO 봉이 진행될 때마다 자동으로 매수·매도 조건을 점검합니다. 실제 계좌나 현금은 사용되지 않습니다.'
                  : '전략을 끄면 새 매수·매도 신호 점검을 즉시 멈춥니다. 이미 체결된 보유 종목은 자동으로 팔리지 않습니다.'}
              </p>
            </div>
          ) : (
            <div className="easy-confirm-impact">
              <strong>어떻게 움직이는 전략인가요?</strong>
              <ul>
                <li>
                  <span>핵심</span> {request.threeLines.coreIdea}
                </li>
                <li>
                  <span>매수</span> {request.threeLines.buyCondition}
                </li>
                <li>
                  <span>매도·방어</span> {request.threeLines.sellAndSafety}
                </li>
              </ul>
            </div>
          )}

          {!isToggle && request.priceExceedsSliceWarning && (
            <div className="easy-price-warning" role="status" data-testid="easy-confirm-price-warning">
              <AlertTriangle size={15} aria-hidden="true" />
              <span>{request.priceExceedsSliceWarning}</span>
            </div>
          )}

          <div className="easy-confirm-safety">
            <ShieldCheck size={16} aria-hidden="true" />
            <span>
              {isToggle
                ? '실거래 주문은 절대 전송되지 않습니다. 원할 때 언제든 다시 끌 수 있습니다.'
                : '추가 직후에는 안전한 "꺼짐(대기)" 상태로 저장됩니다. 실거래 계좌로는 주문되지 않습니다.'}
            </span>
          </div>

          {riskHalted && (
            <div className="easy-confirm-error" role="alert">
              <AlertTriangle size={16} aria-hidden="true" />
              <span>긴급정지가 켜져 있어 지금은 실행할 수 없습니다.</span>
            </div>
          )}

          {errorText && (
            <div className="easy-confirm-error" role="alert">
              <AlertTriangle size={16} aria-hidden="true" />
              <span>{errorText}</span>
            </div>
          )}
        </div>

        <div className="easy-modal-actions">
          <button
            ref={cancelButtonRef}
            type="button"
            className="button secondary"
            disabled={submitting}
            onClick={onCancel}
            data-testid="easy-confirm-cancel"
          >
            취소
          </button>
          <button
            type="button"
            className="button primary"
            disabled={riskHalted || submitting}
            onClick={onConfirm}
            data-testid="easy-confirm-submit"
          >
            {submitting
              ? '처리 중...'
              : isToggle
                ? nextActive
                  ? '확인하고 전략 켜기'
                  : '확인하고 전략 끄기'
                : '확인하고 모의 계좌에 추가'}
          </button>
        </div>
      </div>
    </div>
  );
}
