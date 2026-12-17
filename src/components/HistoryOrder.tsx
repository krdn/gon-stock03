import { Fragment, memo, useEffect, useRef, useState } from 'react';
import { ChevronDown, Copy } from 'lucide-react';
import { won } from '../../shared/model';
import { copyToClipboard } from '../lib/clipboard';
import { Badge } from './ui';
import {
  PAPER_STATUS_LABELS,
  calcFillProgressPct,
  formatKisAverageFillPrice,
  formatKisOrderOrigin,
  formatKstDateTime,
  formatTradeDate,
  type LedgerOrder,
} from '../pages/orders-helpers';

export type { LedgerOrder };
export const paperStatus = PAPER_STATUS_LABELS;

export const HistoryOrder = memo(function HistoryOrder({
  order,
  name,
  reveal,
}: {
  order: LedgerOrder;
  name: string;
  reveal: boolean;
}) {
  const [feedback, setFeedback] = useState('');
  const detail = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (detail.current) detail.current.open = reveal;
  }, [reveal]);

  async function copy(label: string, value: string) {
    const copied = await copyToClipboard(value);
    if (copied) {
      setFeedback(`${label} 복사 완료`);
    } else {
      setFeedback(`${label} 복사 실패 · 값을 선택해 직접 복사하세요.`);
    }
  }

  const avgFill = formatKisAverageFillPrice(order);
  const fillPct = calcFillProgressPct(order.filled, order.qty);
  const originLabel = formatKisOrderOrigin(order);
  const fields: [string, string | undefined][] = [
    ['앱 요청 ID', order.requestId],
    ['증권사 주문번호', order.brokerId],
    ['원장 출처', order.sourceLabel],
  ];

  return (
    <li className="history-order">
      <div className="history-order-main">
        <div className="history-instrument">
          <div className="history-instrument-head">
            <strong>{name}</strong>
            <span className={`order-side-badge ${order.side}`}>{order.side === 'buy' ? '매수' : '매도'}</span>
            <Badge
              tone={
                order.status === 'filled'
                  ? 'teal'
                  : ['unknown', 'rejected', 'partial'].includes(order.status)
                    ? 'amber'
                    : 'neutral'
              }
            >
              {order.status === 'filled' && order.filled === order.qty ? '전량 체결' : paperStatus[order.status]}
            </Badge>
          </div>
          <span>
            {order.code} · {order.orderType === 'market' ? '시장가' : `지정가 ${won(order.price)}원`}
            {order.priceCeiling !== undefined ? ` · 상한 캡 ${won(order.priceCeiling)}원` : ''}
            {` · ${originLabel}`}
          </span>
        </div>
        <div className="history-quantity">
          <strong>체결 {order.filled}주</strong> · 잔량 {order.remaining}주{' '}
          <small>
            주문 {order.qty}주 ({fillPct}%)
            {order.filled > 0 ? ` · 평균 ${avgFill.text}` : ''}
          </small>
        </div>
        <div className="history-time">
          <span>KIS 확인 (KST)</span>
          {order.lastMatchedAt ? (
            <time dateTime={order.lastMatchedAt}>{formatKstDateTime(order.lastMatchedAt)}</time>
          ) : (
            <strong className="history-unknown">미확인</strong>
          )}
        </div>
      </div>
      <details className="history-order-detail" ref={detail}>
        <summary aria-label={`${name} 주문 상세`}>
          주문 상세 <ChevronDown size={14} aria-hidden="true" />
        </summary>
        <dl>
          <dt>주문일</dt>
          <dd>{formatTradeDate(order.tradeDate)}</dd>
          <dt>요청 생성 (KST)</dt>
          <dd>{formatKstDateTime(order.createdAt)}</dd>
          <dt>주문별 KIS 확인 (KST)</dt>
          <dd>{order.lastMatchedAt ? formatKstDateTime(order.lastMatchedAt) : '미확인'}</dd>
          <dt>체결 근거 확인 (KST)</dt>
          <dd>{order.executionObservedAt ? formatKstDateTime(order.executionObservedAt) : '미확인'}</dd>
          <dt>평균 체결단가</dt>
          <dd>
            {avgFill.rounded !== undefined && typeof order.fillAmount === 'number'
              ? `${won(avgFill.rounded)}원 (누적 체결금액 ${won(order.fillAmount)}원 / ${order.filled}주)`
              : avgFill.text}
          </dd>
          {order.confirmedCancelQty !== undefined && (
            <>
              <dt>취소 확인 수량</dt>
              <dd>{order.confirmedCancelQty.toLocaleString('ko-KR')}주</dd>
            </>
          )}
          {order.instrumentName && (
            <>
              <dt>종목명 기준</dt>
              <dd>{order.instrumentName} (현재 종목 마스터 기준)</dd>
            </>
          )}
          <dt>주문 출처</dt>
          <dd>{originLabel}</dd>
          {fields.map(([label, value]) => (
            <Fragment key={label}>
              <dt>{label}</dt>
              <dd>
                <span>{value ?? '미확인'}</span>
                {value && (
                  <button
                    type="button"
                    className="history-copy"
                    aria-label={`${label} 복사`}
                    onClick={() => void copy(label, value)}
                  >
                    <Copy size={15} aria-hidden="true" /> 복사
                  </button>
                )}
              </dd>
            </Fragment>
          ))}
          {order.priceCeiling !== undefined && (
            <>
              <dt>상한 지정가 캡</dt>
              <dd>{won(order.priceCeiling)}원</dd>
            </>
          )}
          {order.orderType !== 'market' && order.price > 0 && (
            <>
              <dt>주문 기준 금액</dt>
              <dd>{won(order.qty * order.price)}원</dd>
            </>
          )}
          {order.strategy && (
            <>
              <dt>전략 실행 정보</dt>
              <dd>
                {order.strategy.id} · rev.{order.strategy.revision} · {order.strategy.signal === 'buy' ? '매수' : '매도'}
                {order.strategy.signalBarDate ? ` (${order.strategy.signalBarDate})` : ''}
              </dd>
            </>
          )}
          <dt>단건 감사 이력</dt>
          <dd>이 실행의 감사 이력은 조회할 수 없습니다.</dd>
        </dl>
        <span role="status" className="history-feedback">
          {feedback}
        </span>
      </details>
    </li>
  );
});
