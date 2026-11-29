import { useId, useState, type FormEvent } from 'react';
import { MAX_ORDER_QTY, paperQuantitySetting } from '../../shared/contracts';
import { useWorkbench } from '../context';
import { Panel } from './ui';

/**
 * KIS 모의 수동 주문 1회 수량 상한을 조회·저장하는 설정 패널.
 * 저장 즉시 수동 주문 한도에 반영되며, 1회 승인 한도와 함께 최솟값(`Math.min`)으로 적용된다.
 */
export function PaperQuantitySetting({ saved, approvalLimit }: { saved: number; approvalLimit?: number }) {
  const { act, busy, available } = useWorkbench();
  const [draft, setDraft] = useState<string | null>(null);
  const hintId = useId();
  const value = draft ?? String(saved);

  async function save(event: FormEvent) {
    event.preventDefault();
    const input = paperQuantitySetting.safeParse({ maxQty: Number(value) });
    if (!input.success || !available || busy) return;
    try {
      await act('kis/quantity-setting', input.data);
      setDraft(null);
    } catch {
      /* Keep the edited value for correction. */
    }
  }

  return (
    <Panel title="KIS 모의 수동 주문 한도" className="top-gap ts-compact-panel">
      <form className="button-row ts-qty-form" onSubmit={save}>
        <label className="field">
          주문당 수량 상한 (주)
          <input
            type="number"
            min="1"
            max={MAX_ORDER_QTY}
            step="1"
            required
            aria-describedby={hintId}
            value={value}
            onChange={event => setDraft(event.target.value)}
            disabled={!available || busy}
          />
        </label>
        <button className="button secondary" disabled={!available || busy}>
          수량 한도 저장
        </button>
      </form>
      <p id={hintId} className="ts-field-hint">
        범위 1 ~ {MAX_ORDER_QTY.toLocaleString('ko-KR')}주 정수 · KIS 모의 수동 주문에 즉시 적용
      </p>
      <p className="muted ts-status-line">
        {available ? `저장된 수동 주문 한도 ${saved}주` : '수동 주문 한도 확인 대기'}
        {approvalLimit !== undefined &&
          ` · 이번 1회 승인 상한 ${approvalLimit}주 · 적용 한도 ${Math.min(saved, approvalLimit)}주`}
      </p>
    </Panel>
  );
}
