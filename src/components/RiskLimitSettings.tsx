import { useEffect, useId, useRef, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { useWorkbench } from '../context';
import { evaluateRiskLimitWarnings } from '../pages/trading-settings-helpers';
import { Panel } from './ui';

/**
 * DEMO·KIS 모의 공통 매매 한도(1회 주문·종목별 최대 투자금·공통 손실 한도) 설정 패널.
 * 저장 중 추가 편집값을 보존하고, `maxOrder > maxPosition`·`dailyLoss > maxPosition` 논리 역전 주의를 실시간 표시한다.
 */
export function RiskLimitSettings() {
  const { state, act, available, busy } = useWorkbench();
  const [maxOrder, setMaxOrder] = useState(state.risk.maxOrder);
  const [maxPosition, setMaxPosition] = useState(state.risk.maxPosition);
  const [dailyLoss, setDailyLoss] = useState(state.risk.dailyLoss);
  const [dirty, setDirty] = useState(false);
  const editVersion = useRef(0);
  const hintBase = useId();

  useEffect(() => {
    if (!dirty && available) {
      setMaxOrder(state.risk.maxOrder);
      setMaxPosition(state.risk.maxPosition);
      setDailyLoss(state.risk.dailyLoss);
    }
  }, [dirty, available, state.risk.maxOrder, state.risk.maxPosition, state.risk.dailyLoss]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const submittedVersion = editVersion.current;
    try {
      await act('risk', { maxOrder, maxPosition, dailyLoss });
      if (editVersion.current === submittedVersion) setDirty(false);
    } catch {
      /* Workspace displays the failure. */
    }
  }

  const edit = () => {
    editVersion.current++;
    setDirty(true);
  };

  const inversionWarnings = available
    ? evaluateRiskLimitWarnings({ maxOrder, maxPosition, dailyLoss })
    : [];

  return (
    <Panel title="매매 한도" action={<ShieldCheck size={20} aria-hidden="true" />}>
      <form onSubmit={save}>
        <div className="ts-field-group">
          <label className="field">
            1회 주문 한도 (원)
            <input
              type="number"
              min="10000"
              max="100000000"
              step="1"
              required
              disabled={!available}
              aria-describedby={`${hintBase}-order`}
              value={maxOrder}
              onChange={e => {
                edit();
                setMaxOrder(Number(e.target.value));
              }}
            />
          </label>
          <p id={`${hintBase}-order`} className="ts-field-hint">
            10,000 ~ 100,000,000원 · 단일 주문 1건의 최대 허용 금액
          </p>
        </div>
        <div className="ts-field-group">
          <label className="field">
            종목별 최대 투자금 (원)
            <input
              type="number"
              min="10000"
              max="100000000"
              step="1"
              required
              disabled={!available}
              aria-describedby={`${hintBase}-position`}
              value={maxPosition}
              onChange={e => {
                edit();
                setMaxPosition(Number(e.target.value));
              }}
            />
          </label>
          <p id={`${hintBase}-position`} className="ts-field-hint">
            10,000 ~ 100,000,000원 · 단일 종목 보유액과 매수 예약액 합산 상한
          </p>
        </div>
        <div className="ts-field-group">
          <label className="field">
            공통 손실 한도 (원)
            <input
              type="number"
              min="1000"
              max="100000000"
              step="1"
              required
              disabled={!available}
              aria-describedby={`${hintBase}-loss`}
              value={dailyLoss}
              onChange={e => {
                edit();
                setDailyLoss(Number(e.target.value));
              }}
            />
          </label>
          <p id={`${hintBase}-loss`} className="ts-field-hint">
            1,000 ~ 100,000,000원 · 당일 누적 손실 도달 시 신규 주문 자동 차단
          </p>
        </div>

        {inversionWarnings.length > 0 && (
          <div className="ts-inline-warn" role="status" aria-label="한도 논리 역전 주의">
            {inversionWarnings.map(w => (
              <p key={w.id}>{w.message}</p>
            ))}
          </div>
        )}

        <p className="muted prose">
          금액 한도는 DEMO 수동·전략과 KIS 모의 수동·전략 주문에 공통 적용됩니다. KIS 전략은 실시간·승인 검사도 통과해야
          합니다. 이미 접수된 주문은 한도 변경으로 취소되지 않습니다.
        </p>
        {dirty && <p role="status">저장하지 않은 변경이 있습니다.</p>}
        <button className="button primary" disabled={!available || busy}>
          한도 저장
        </button>
      </form>
    </Panel>
  );
}
