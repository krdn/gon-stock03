import { z } from 'zod';
import type { ConnectionState, ConnectionFailure, Event, PaperAudit, State } from '../shared/model.ts';
import { record } from './engine.ts';

const status = {
  sending: '전송 중',
  accepted: '접수 · 미체결',
  unknown: '응답 불명 · 대조 필요',
  rejected: '거부 · 미접수',
  partial: '부분체결',
  filled: '체결',
  cancelled: '취소',
  unacknowledged: '미확인 외부 주문',
  pending_match: '복구 매칭 유예',
  acknowledged: '외부 주문 확인됨',
};
const action = { sending: '주문 전송 시작', response: '주문 응답', reconcile: '주문 대조', reconcile_contradiction: '종결 주문 대조 모순', 'buy-halt-clear': '체결 모순 매수 잠금 해제', 'owner-reanchor': '포지션 소유자 재앵커링', foreign_order: '외부 주문 감지', 'foreign-order-acknowledge': '외부 주문 확인 해제', restart: '재시작 불명 전환', 'recovery-inspect': '불명 복구 조회', 'recovery-confirm': '불명 복구 확인', 'cancel-attempt': '한정 취소 시도', 'cancel-response': '한정 취소 응답' };
export function paperEvent(audit: PaperAudit, read: boolean): Event {
  const requestId = z.uuid().safeParse(audit.requestId);
  const detail =
    audit.action === 'reconcile_contradiction'
      ? `이미 종결(${status[audit.after]})된 주문 또는 포지션 원장에 모순된 KIS 대조 응답이 감지되어 원장 덮어쓰기를 차단했습니다. KIS 모의 매매 화면의 원장과 감사 이력을 확인하세요.`
      : audit.action === 'owner-reanchor'
        ? audit.ownerReanchor
          ? `운영자 잠금 해제 후 브로커 실잔고(${audit.ownerReanchor.heldQty}주) 기준으로 종목(${audit.ownerReanchor.code}) 소유자 수량을 재정렬했습니다(managedQty ${audit.ownerReanchor.beforeManagedQty}→${audit.ownerReanchor.afterManagedQty}주, autopilot ${audit.ownerReanchor.beforeOwners.autopilot}→${audit.ownerReanchor.afterOwners.autopilot}주 · manual ${audit.ownerReanchor.beforeOwners.manual}→${audit.ownerReanchor.afterOwners.manual}주 · probation ${audit.ownerReanchor.beforeOwners.probation}→${audit.ownerReanchor.afterOwners.probation}주).`
          : '운영자 잠금 해제 후 브로커 실잔고 기준으로 포지션 소유자 수량을 재정렬했습니다.'
        : audit.action === 'foreign_order'
        ? audit.before === 'acknowledged'
          ? '개별 확인 해제했던 외부 브로커 주문에 추가 체결이 감지되어 자동 경로 신규 매수를 재차단했습니다. KIS 모의 매매 화면에서 외부 주문을 다시 확인하세요.'
          : audit.before === 'pending_match'
            ? '복구 매칭 유예 중이던 브로커 주문이 로컬 주문과 연결되지 않아 미확인 외부 주문으로 확정하고 자동 경로 신규 매수를 차단했습니다.'
            : '로컬 원장에 없는 외부 브로커 주문이 감지되어 자동 신규 매수를 즉시 차단했습니다. KIS 모의 매매 화면에서 외부 주문을 확인하세요.'
        : audit.action === 'foreign-order-acknowledge'
          ? `운영자 확인 사유(${audit.foreignAcknowledge?.reason ?? audit.recovery?.reason ?? '사유 기록됨'})로 미확인 외부 주문(${audit.foreignAcknowledge?.acknowledgedIds.length ?? 1}건) 차단을 개별 해제했습니다.`
          : `${audit.before ? status[audit.before] : audit.action === 'sending' ? '미전송' : '이전 상태 미기록'} → ${status[audit.after]}. KIS 모의 매매 화면의 원장을 확인하세요.`;
  const level: Event['level'] =
    audit.action === 'reconcile_contradiction' || audit.action === 'foreign_order'
      ? 'error'
      : audit.after === 'unknown' || audit.after === 'rejected'
        ? 'warning'
        : 'info';
  return { id: `paper:${audit.id}`, time: audit.at, title: `KIS ${action[audit.action]}`, detail, level, read, environment: 'kis-paper', target: 'paper', ...(requestId.success ? { requestId: requestId.data } : {}) };
}
export function presentEvent(event: Event): Event {
  if (event.target) return event;
  const kis = event.title.startsWith('KIS');
  const risk = /위험|긴급정지|신규 주문 허용/.test(event.title);
  return { ...event, ...(kis ? { title: 'KIS 모의 주문 기록', detail: '기존 KIS 주문 이벤트입니다. 자세한 상태는 모의 매매 원장을 확인하세요.' } : {}), environment: kis ? 'kis-paper' : risk ? 'shared' : 'demo', target: kis ? 'paper' : risk ? 'risk' : /전략|재생/.test(event.title) ? 'strategies' : /주문/.test(event.title) ? 'orders' : undefined };
}
export function recordKisEvent(state: State, title: string, detail: string, target: 'paper' | 'settings', requestId?: string, level: Event['level'] = 'warning') {
  const prior = requestId ? state.events.find(e => e.requestId === requestId && e.title === title) : state.events.find(e => e.environment === 'kis-paper' && e.target === target && !e.requestId);
  if (prior?.title === title && prior.detail === detail) return;
  record(state, title, detail, level, { environment: 'kis-paper', target, ...(requestId ? { requestId } : {}) });
}
export function recordConnection(state: State, connection: ConnectionState, failed?: ConnectionFailure['kind'] | null) {
  const failure = failed !== undefined ? failed : connection.failure?.kind ?? connection.authentication.failure?.kind;
  const reasons = { missing: '필수 설정 미주입', invalid: '설정 형식 오류', expired: '인증 만료', permission: '이용 권한 오류', 'rate-limit': '호출 제한', network: '연결 실패', upstream: '외부 서버 오류', contract: '응답 계약 불일치', rejected: '조회 거부' };
  const ready = failed === undefined && connection.status.phase === 'ready';
  recordKisEvent(state, ready ? 'KIS 연결·잔고 확인' : 'KIS 연결 확인 실패', ready ? 'REST 잔고 전체 조회를 확인했습니다. 실시간 연결 상태는 아닙니다.' : `${failure ? reasons[failure] : '전체 조회 미확인'}. 연결·설정 화면에서 원인과 복구 방법을 확인하세요.`, 'settings', undefined, ready ? 'info' : 'warning');
}
