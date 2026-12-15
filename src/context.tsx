import { createContext, useContext } from 'react';
import type { State, DataStatus, ConnectionState, PaperRiskSnapshot, KisPerformanceSummary } from '../shared/model';
export {
  ClockContext,
  ClockProvider,
  UNTRUSTED_CLOCK_SOURCE,
  computeServerNow,
  useServerNow,
  type ClockSource,
} from './context/ClockContext';

/** DEMO 주문 변경 작업(정정·취소)의 영속 피드백(화면 전환·재마운트 후에도 유지). */
export interface DemoOrderFeedback {
  kind: 'status' | 'error';
  message: string;
  code?: string;
  status?: number | null;
  action?: 'revise' | 'cancel';
}

export interface ActJsonOptions {
  timeoutMs?: number;
  /** 요청 완료 후(언마운트·화면 이탈 포함) 결과에서 전역 토스트·영속 피드백을 생성하는 해석기. */
  interpretOutcome?: (result: ActJsonResult) => {
    feedback: DemoOrderFeedback;
    toastText: string;
    toastError: boolean;
  };
}

export interface ActJsonResult {
  ok: boolean;
  status: number | null;
  body: unknown;
  code?: string;
  notSent: boolean;
  busyBlocked: boolean;
  networkError: boolean;
  timedOut: boolean;
  refreshFailed: boolean;
}

export interface Workbench {
  server?: { instanceId: string; startedAt: string; isolated?: boolean };
  realtime?: import('../shared/realtime').RealtimeStatus;
  autopilot?: import('../shared/paper-autopilot').PaperAutopilotSnapshot;
  state: State;
  status: DataStatus;
  connection: ConnectionState;
  paperRisk?: PaperRiskSnapshot;
  performanceSummary?: KisPerformanceSummary;
  busy: boolean;
  available: boolean;
  act: <T = unknown>(path: string, body?: unknown) => Promise<T>;
  actJson: (path: string, body?: unknown, options?: ActJsonOptions) => Promise<ActJsonResult>;
  demoOrderFeedback: DemoOrderFeedback | null;
  setDemoOrderFeedback: (feedback: DemoOrderFeedback | null) => void;
  clearOrdersToast: () => void;
  refresh: () => Promise<void>;
  syncStateAfterAction?: () => Promise<'ok' | 'restarted' | 'failed'>;
}

export const WorkbenchContext = createContext<Workbench | null>(null);
export function useWorkbench() {
  const value = useContext(WorkbenchContext);
  if (!value) throw new Error('워크스페이스가 없습니다.');
  return value;
}
