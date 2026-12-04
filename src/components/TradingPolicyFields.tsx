import { useId } from 'react';
import { Link } from 'react-router-dom';
import { KRX_OPERATIONAL_YEARS } from '../../shared/krx-calendar';
import type { TradingTerms } from '../../shared/trading-plan';
import {
  krxHours,
  defaultOncePolicy,
  defaultStrategyPolicy,
  type OncePolicy,
  type StrategyPolicy,
} from '../../shared/trading-policy';
import { kstDateFromMs } from '../pages/trading-settings-helpers';

const OPERATIONAL_YEARS_LABEL = `${KRX_OPERATIONAL_YEARS[0]}~${KRX_OPERATIONAL_YEARS[KRX_OPERATIONAL_YEARS.length - 1]}년`;

/** 정수 입력용 공용 필드(선택적 인라인 실무 설명을 `<label>` 바깥 `aria-describedby`로 연결한다). */
export function NumberField({
  label,
  value,
  max,
  min = 1,
  hint,
  onChange,
}: {
  label: string;
  value: number;
  max?: number;
  min?: number;
  hint?: string;
  onChange: (value: number) => void;
}) {
  const hintId = useId();
  const field = (
    <label className="field">
      {label}
      <input
        type="number"
        min={min}
        max={max}
        step="1"
        required
        aria-describedby={hint ? hintId : undefined}
        value={value === 0 && min > 0 ? '' : value}
        onChange={e => onChange(Number(e.target.value))}
      />
    </label>
  );
  if (!hint) return field;
  return (
    <div className="ts-field-group">
      {field}
      <p id={hintId} className="ts-field-hint">
        {hint}
      </p>
    </div>
  );
}

export const priceNames = {
  current: '입력 지정가와 재조회 현재가 일치',
  cappedCurrent: '재조회 현재가로 매수 · 단가 상한 지정',
  fixed: '계약 고정 지정가',
  lower: '당일 하한가와 고정 단가 일치',
};

/**
 * 한정 실행(`once`)·전략 계약(`strategy`)의 14종 세부 실행 정책 편집 필드.
 * 기기 시계를 사용하지 않고 선택적 `validServerNow`만 참조한다.
 */
export function TradingPolicyFields({
  terms,
  edit,
  validServerNow = null,
}: {
  terms: TradingTerms;
  edit: (terms: TradingTerms) => void;
  validServerNow?: number | null;
}) {
  const hintBase = useId();
  const p =
    terms.kind === 'once' ? (terms.policy ?? defaultOncePolicy(terms.date)) : (terms.policy ?? defaultStrategyPolicy());
  const updateCommon = (patch: Partial<Omit<StrategyPolicy, 'signalSeconds' | 'orderType'>>) => {
    if (terms.kind === 'once')
      edit({ ...terms, policy: { ...(terms.policy ?? defaultOncePolicy(terms.date)), ...patch } });
    else edit({ ...terms, policy: { ...(terms.policy ?? defaultStrategyPolicy()), ...patch } });
  };
  const updateOnce = (patch: Partial<OncePolicy>) => {
    if (terms.kind === 'once')
      edit({ ...terms, policy: { ...(terms.policy ?? defaultOncePolicy(terms.date)), ...patch } });
  };
  return (
    <>
      {terms.kind === 'once' && 'priceMode' in p && (
        <>
          {terms.orderType === 'limit' && (
            <>
              <div className="ts-field-group">
                <label className="field">
                  지정가 기준
                  <select
                    aria-describedby={`${hintBase}-priceMode`}
                    value={p.priceMode}
                    onChange={e => {
                      const mode = e.target.value as OncePolicy['priceMode'];
                      updateOnce({ priceMode: mode, limitPrice: mode === 'current' ? undefined : p.limitPrice });
                    }}
                  >
                    {Object.entries(priceNames)
                      .filter(([mode]) => mode !== 'cappedCurrent' || p.side === 'buy')
                      .map(([value, title]) => (
                        <option key={value} value={value}>
                          {title}
                        </option>
                      ))}
                  </select>
                </label>
                <p id={`${hintBase}-priceMode`} className="ts-field-hint">
                  주문 직전 재조회 현재가와 비교할 가격 규칙(매수 상한 현재가는 매수 전용)
                </p>
              </div>
              {p.priceMode !== 'current' && (
                <NumberField
                  label={p.priceMode === 'cappedCurrent' ? '매수 단가 상한 (원)' : '계약 고정 단가 (원)'}
                  max={10000000}
                  hint="1 ~ 10,000,000원 정수 · 승인 주문대금 이하여야 정책 검사를 통과합니다."
                  value={p.limitPrice ?? 0}
                  onChange={limitPrice => updateOnce({ limitPrice })}
                />
              )}
            </>
          )}
          <NumberField
            label="주문 후 조회·잔량 대응 시간 (초)"
            value={p.observationSeconds}
            max={86400}
            hint="1 ~ 86,400초 · 주문 접수 뒤 체결·잔량을 추적하고 취소 대응을 허용하는 시간"
            onChange={observationSeconds => updateOnce({ observationSeconds })}
          />
          {p.side === 'buy' && (
            <NumberField
              label="매수 후 남길 현금 (원)"
              min={0}
              max={100000000}
              hint="0 ~ 100,000,000원 · 매수 체결 후 예수금으로 남겨 둘 최소 안전 잔액"
              value={p.cashReserve}
              onChange={cashReserve => updateOnce({ cashReserve })}
            />
          )}
          <div className="ts-field-group">
            <label className="check-row">
              <input
                type="checkbox"
                aria-describedby={`${hintBase}-pending`}
                checked={p.allowPending}
                onChange={e => updateOnce({ allowPending: e.target.checked })}
              />
              계좌에 미체결이 있어도 예약 수량·금액을 반영해 검사
            </label>
            <p id={`${hintBase}-pending`} className="ts-field-hint">
              켜면 기존 미체결 예약액을 합산해 한도를 검사하며, API 1회 잔량 취소 옵션은 비활성화됩니다.
            </p>
          </div>
          <label className="field">
            1회 승인 소진 시점
            <select
              value={p.consumeAt}
              onChange={e => updateOnce({ consumeAt: e.target.value as OncePolicy['consumeAt'] })}
            >
              <option value="preflight">계좌 사전검사 시작 시</option>
              <option value="validated">사전검사 통과 후 전송 예약 시</option>
            </select>
          </label>
          <p className="muted">
            사전검사 통과 후 소진을 선택하면 미전송 실패를 수정하고 직접 다시 시도할 수 있습니다. 전송 예약 후에는 같은
            승인으로 추가 주문할 수 없습니다.
          </p>
        </>
      )}
      {terms.kind === 'strategy' && 'signalSeconds' in p && (
        <div className="ts-field-group">
          <label className="field">
            전략 주문 방식
            <select
              aria-describedby={`${hintBase}-orderType`}
              value={p.orderType}
              onChange={e => edit({ ...terms, policy: { ...p, orderType: e.target.value as 'limit' | 'market' } })}
            >
              <option value="limit">신호 가격 지정가</option>
              <option value="market">시장가 · 상한가로 예산 예약</option>
            </select>
          </label>
          <p id={`${hintBase}-orderType`} className="ts-field-hint">
            지정가는 신호 체결가로 주문하며, 시장가는 상한가 기준으로 한도·예산을 보수 예약합니다.
          </p>
        </div>
      )}
      <NumberField
        label="시세 유효시간 (초)"
        value={p.quoteSeconds}
        max={600}
        hint="1 ~ 600초 · 최근 시세 수신 경과가 이 기준을 넘으면 주문을 차단합니다."
        onChange={quoteSeconds => updateCommon({ quoteSeconds })}
      />
      {terms.kind === 'strategy' && 'signalSeconds' in p && (
        <NumberField
          label="원 신호 유효시간 (초)"
          value={p.signalSeconds}
          max={600}
          hint="1 ~ 600초 · 전략 신호 발생 후 실제 주문 전송까지 허용하는 최대 지연"
          onChange={signalSeconds => edit({ ...terms, policy: { ...p, signalSeconds } })}
        />
      )}
      <div className="button-row">
        {(['open', 'close'] as const).map((key, i) => (
          <label className="field" key={key}>
            실행 {i ? '마감' : '개시'} 시각 (KST)
            <input
              type="time"
              required
              value={p.session[key]}
              onChange={e => updateCommon({ session: { ...p.session, [key]: e.target.value } })}
            />
          </label>
        ))}
      </div>
      <p className="muted">
        거래일({OPERATIONAL_YEARS_LABEL} KRX 스냅샷)을 확인하고 입력하세요. 설정 구간과 KRX 정규장이 겹치는 시간에만
        주문합니다. 2026년 11월 19일 정규장은 10:00~16:30이며, 2027년 연초 개장일(2027-01-04)과 수능일(2027-11-18)은
        KRX 공식 시간 공지를 확인해 특별 개장일 공지에 입력하세요.
      </p>
      <NumberField
        label="종목 마스터 유효기간 (일)"
        max={30}
        hint="1 ~ 30일 · 이 기간 이내 갱신된 KRX 종목 마스터가 필요합니다 (/data 확인)."
        value={p.masterDays}
        onChange={masterDays => updateCommon({ masterDays })}
      />
      <details>
        <summary>특별 개장일 공지 입력</summary>
        <label className="check-row">
          <input
            type="checkbox"
            checked={!!p.exchangeNotice}
            onChange={e => {
              const parsedStart = terms.kind === 'strategy' ? Date.parse(terms.startsAt) : NaN;
              const date =
                terms.kind === 'once'
                  ? terms.date
                  : Number.isFinite(parsedStart)
                    ? kstDateFromMs(parsedStart)
                    : validServerNow !== null
                      ? kstDateFromMs(validServerNow)
                      : '';
              updateCommon({ exchangeNotice: e.target.checked ? { date, ...krxHours(date), source: '' } : undefined });
            }}
          />
          해당 날짜의 공식 정규장 공지를 직접 확인해 고정
        </label>
        {p.exchangeNotice && (
          <>
            <label className="field">
              공지 거래일
              <input
                type="date"
                required
                readOnly={terms.kind === 'once'}
                value={p.exchangeNotice.date}
                onChange={e => updateCommon({ exchangeNotice: { ...p.exchangeNotice!, date: e.target.value } })}
              />
            </label>
            {(['open', 'close'] as const).map((key, i) => (
              <label className="field" key={key}>
                공지 {i ? '폐장' : '개장'} 시각
                <input
                  type="time"
                  required
                  value={p.exchangeNotice![key]}
                  onChange={e => updateCommon({ exchangeNotice: { ...p.exchangeNotice!, [key]: e.target.value } })}
                />
              </label>
            ))}
            <label className="field">
              KRX·한국투자증권 공식 공지 URL
              <input
                type="url"
                required
                value={p.exchangeNotice.source}
                onChange={e => updateCommon({ exchangeNotice: { ...p.exchangeNotice!, source: e.target.value } })}
              />
            </label>
            <p>
              준비자가 확인한 해당일 공지와 실행 시간창의 교집합을 사용합니다. 공지 내용·휴장일을 자동 수집하지
              않습니다.
            </p>
          </>
        )}
      </details>
      <details>
        <summary>KIS 응답 대기·시세 재연결·불명 복구</summary>
        <NumberField
          label="KIS 요청 응답 대기 (초)"
          max={120}
          hint="1 ~ 120초 · 단건 REST API 호출 응답 제한 시간"
          value={p.requestSeconds}
          onChange={requestSeconds => updateCommon({ requestSeconds })}
        />
        <NumberField
          label="잔고 전체 조회 대기 (초)"
          max={600}
          hint="1 ~ 600초 · 다중 페이지 잔고 전체 조회 제한 시간"
          value={p.balanceSeconds}
          onChange={balanceSeconds => updateCommon({ balanceSeconds })}
        />
        <NumberField
          label="KIS 요청 간 추가 대기 (ms)"
          min={0}
          max={30000}
          hint="0 ~ 30,000ms · 호출 제한 방어를 위한 연속 요청 간 추가 지연"
          value={p.extraSpacingMs}
          onChange={extraSpacingMs => updateCommon({ extraSpacingMs })}
        />
        <NumberField
          label="시세 재연결 횟수"
          min={0}
          max={20}
          hint="0 ~ 20회 · 실시간 WebSocket 단절 시 자동 재연결 상한"
          value={p.reconnects}
          onChange={reconnects => updateCommon({ reconnects })}
        />
        <NumberField
          label="실시간 수신 대기 (초)"
          max={600}
          hint="1 ~ 600초 · 체결가 무응답으로 단절을 판정하는 대기 시간"
          value={p.silenceSeconds}
          onChange={silenceSeconds => updateCommon({ silenceSeconds })}
        />
        <NumberField
          label="주문 복구 조회 근거 유효시간 (초)"
          max={3600}
          hint="1 ~ 3,600초 · 응답 불명 주문 대조 결과의 유효 인정 기간"
          value={p.recoverySeconds}
          onChange={recoverySeconds => updateCommon({ recoverySeconds })}
        />
        <p>
          재연결 후에는 REST 계좌 대조와 전략 재시작이 필요합니다. 응답 불명 주문은{' '}
          <Link to="/paper">모의 주문 원장</Link>에서 확인하세요.
        </p>
      </details>
    </>
  );
}
