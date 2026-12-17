import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RealtimeStatus } from '../shared/realtime.ts';
import { copyToClipboard, copyToClipboardWithResult } from '../src/lib/clipboard.ts';
import { downloadLocalFile } from '../src/lib/download.ts';
import {
  REALTIME_PHASE_COMPACT_LABELS,
  REALTIME_PHASE_GUIDE_LABELS,
  REALTIME_PHASE_LABELS,
  REALTIME_PHASE_PREFIXED_LABELS,
  getRealtimePhaseLabel,
} from '../src/lib/realtime-phase-labels.ts';
import { REALTIME_PHASE_LABELS as DASHBOARD_REALTIME_PHASE_LABELS } from '../src/pages/dashboard-helpers.ts';
import { DESIGN_REALTIME_PHASE_LABELS } from '../src/pages/design-helpers.ts';
import { PAPER_REALTIME_PHASE_LABELS } from '../src/pages/paper-helpers.ts';

interface MockAnchor {
  href: string;
  download: string;
  style: Record<string, string>;
  parentNode: { removeChild: (node: MockAnchor) => void } | null;
  clicked: boolean;
  removed: boolean;
  click: () => void;
  remove: () => void;
}

interface MockTextarea {
  value: string;
  attrs: Record<string, string>;
  style: Record<string, string>;
  parentNode: { removeChild: (node: MockTextarea) => void } | null;
  selected: boolean;
  removed: boolean;
  setAttribute: (k: string, v: string) => void;
  select: () => void;
  remove: () => void;
}

/** 전역 속성을 안전하게 임시 교체하고 테스트 종료 시 원복한다. */
function withGlobalOverride<T>(
  key: 'document' | 'navigator' | 'window',
  value: T,
  fn: () => Promise<void> | void,
): Promise<void> {
  const target = globalThis as Record<string, unknown>;
  const desc = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, {
    value,
    configurable: true,
    writable: true,
  });
  return Promise.resolve()
    .then(() => fn())
    .finally(() => {
      if (desc) {
        Object.defineProperty(target, key, desc);
      } else {
        delete target[key];
      }
    });
}

test('downloadLocalFile: Blob URL 생성·a 클릭·DOM 제거·지연 revokeObjectURL을 순서대로 수행한다', async () => {
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const createdBlobs: Blob[] = [];
  const revokedUrls: string[] = [];
  const scheduled: Array<{ fn: () => void; delay: number }> = [];
  const createdAnchors: MockAnchor[] = [];
  let appended = 0;
  let removedViaParent = 0;

  URL.createObjectURL = (obj: Blob | MediaSource) => {
    createdBlobs.push(obj as Blob);
    return 'blob:mock-download-1';
  };
  URL.revokeObjectURL = (url: string) => {
    revokedUrls.push(url);
  };

  try {
    const mockBody = {
      appendChild(node: MockAnchor) {
        appended += 1;
        node.parentNode = mockBody;
      },
      removeChild(node: MockAnchor) {
        removedViaParent += 1;
        node.parentNode = null;
        node.removed = true;
      },
    };
    const mockDocument = {
      body: mockBody,
      createElement(tag: string): MockAnchor {
        assert.equal(tag, 'a');
        const anchor: MockAnchor = {
          href: '',
          download: '',
          style: {},
          parentNode: null,
          clicked: false,
          removed: false,
          click() {
            this.clicked = true;
          },
          remove() {
            this.removed = true;
          },
        };
        createdAnchors.push(anchor);
        return anchor;
      },
    };
    const mockWindow = {
      setTimeout(fn: () => void, delay: number) {
        scheduled.push({ fn, delay });
        return 1;
      },
    };

    await withGlobalOverride('document', mockDocument, () =>
      withGlobalOverride('window', mockWindow, () => {
        downloadLocalFile('report.json', '{"ok":true}\n', 'application/json;charset=utf-8', 750);
      }),
    );

    assert.equal(createdBlobs.length, 1);
    assert.equal(createdBlobs[0].type, 'application/json;charset=utf-8');
    assert.equal(await createdBlobs[0].text(), '{"ok":true}\n');
    assert.equal(createdAnchors.length, 1);
    const createdAnchor = createdAnchors[0];
    assert.equal(createdAnchor.href, 'blob:mock-download-1');
    assert.equal(createdAnchor.download, 'report.json');
    assert.equal(createdAnchor.style.display, 'none');
    assert.equal(appended, 1);
    assert.equal(createdAnchor.clicked, true);
    assert.equal(removedViaParent, 1);
    assert.equal(createdAnchor.removed, true);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].delay, 750);
    assert.deepEqual(revokedUrls, []);

    scheduled[0].fn();
    assert.deepEqual(revokedUrls, ['blob:mock-download-1']);
  } finally {
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }
});

test('downloadLocalFile: click() 예외가 발생해도 임시 a 요소 제거와 revokeObjectURL 예약을 보장한다', async () => {
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const revokedUrls: string[] = [];
  const scheduled: Array<() => void> = [];
  let removedViaParent = 0;

  URL.createObjectURL = () => 'blob:mock-download-err';
  URL.revokeObjectURL = (url: string) => {
    revokedUrls.push(url);
  };

  try {
    const mockBody = {
      appendChild(node: MockAnchor) {
        node.parentNode = mockBody;
      },
      removeChild(node: MockAnchor) {
        removedViaParent += 1;
        node.parentNode = null;
        node.removed = true;
      },
    };
    const mockDocument = {
      body: mockBody,
      createElement(): MockAnchor {
        return {
          href: '',
          download: '',
          style: {},
          parentNode: null,
          clicked: false,
          removed: false,
          click() {
            throw new Error('click blocked');
          },
          remove() {
            this.removed = true;
          },
        };
      },
    };
    const mockWindow = {
      setTimeout(fn: () => void) {
        scheduled.push(fn);
        return 1;
      },
    };

    await assert.rejects(
      () =>
        withGlobalOverride('document', mockDocument, () =>
          withGlobalOverride('window', mockWindow, () => {
            downloadLocalFile('fail.csv', 'a,b\n', 'text/csv;charset=utf-8');
          }),
        ),
      /click blocked/,
    );

    assert.equal(removedViaParent, 1);
    assert.equal(scheduled.length, 1);
    scheduled[0]();
    assert.deepEqual(revokedUrls, ['blob:mock-download-err']);
  } finally {
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }
});

test('copyToClipboard: Clipboard API 성공·거부·미지원을 예외 없이 구분한다', async () => {
  const written: string[] = [];

  // 1) 정상 복사
  await withGlobalOverride(
    'navigator',
    {
      clipboard: {
        async writeText(text: string) {
          written.push(text);
        },
      },
    },
    async () => {
      const res = await copyToClipboardWithResult('005930');
      assert.deepEqual(res, { ok: true, method: 'clipboard' });
      assert.equal(await copyToClipboard('000660'), true);
    },
  );
  assert.deepEqual(written, ['005930', '000660']);

  // 2) 권한 거부 등 예외 발생 -> failed
  await withGlobalOverride(
    'navigator',
    {
      clipboard: {
        async writeText() {
          throw new Error('NotAllowedError');
        },
      },
    },
    async () => {
      const res = await copyToClipboardWithResult('denied');
      assert.deepEqual(res, { ok: false, reason: 'failed' });
      assert.equal(await copyToClipboard('denied'), false);
    },
  );

  // 3) Clipboard API 미지원 -> unavailable
  await withGlobalOverride('navigator', {}, async () => {
    const res = await copyToClipboardWithResult('no-api');
    assert.deepEqual(res, { ok: false, reason: 'unavailable' });
    assert.equal(await copyToClipboard('no-api'), false);
  });
});

test('copyToClipboard: fallbackExecCommand 옵션 활성화 시 textarea 폴백 및 정리 동작을 검증한다', async () => {
  const textareas: MockTextarea[] = [];
  let execResult = true;
  let removedCount = 0;

  const mockBody = {
    appendChild(node: MockTextarea) {
      node.parentNode = mockBody;
    },
    removeChild(node: MockTextarea) {
      removedCount += 1;
      node.parentNode = null;
      node.removed = true;
    },
  };
  const mockDocument = {
    body: mockBody,
    createElement(tag: string): MockTextarea {
      assert.equal(tag, 'textarea');
      const textarea: MockTextarea = {
        value: '',
        attrs: {},
        style: {},
        parentNode: null,
        selected: false,
        removed: false,
        setAttribute(k: string, v: string) {
          this.attrs[k] = v;
        },
        select() {
          this.selected = true;
        },
        remove() {
          this.removed = true;
        },
      };
      textareas.push(textarea);
      return textarea;
    },
    execCommand(cmd: string) {
      assert.equal(cmd, 'copy');
      return execResult;
    },
  };

  await withGlobalOverride('navigator', {}, () =>
    withGlobalOverride('document', mockDocument, async () => {
      const okRes = await copyToClipboardWithResult('hello-md', { fallbackExecCommand: true });
      assert.deepEqual(okRes, { ok: true, method: 'execCommand' });
      assert.equal(textareas.length, 1);
      const lastTextarea = textareas[0];
      assert.equal(lastTextarea.value, 'hello-md');
      assert.equal(lastTextarea.attrs.readonly, 'true');
      assert.equal(lastTextarea.selected, true);
      assert.equal(lastTextarea.removed, true);

      execResult = false;
      const failRes = await copyToClipboardWithResult('fail-md', { fallbackExecCommand: true });
      assert.deepEqual(failRes, { ok: false, reason: 'failed' });
      assert.equal(removedCount, 2);
    }),
  );
});

test('REALTIME_PHASE_LABELS SSOT: 모든 단계 한국어 라벨과 파생 맵·재노출 참조 일치를 검증한다', () => {
  const allPhases: RealtimeStatus['phase'][] = [
    'stopped',
    'connecting',
    'reconciling',
    'ready',
    'disconnected',
    'error',
  ];

  // 표준 SSOT 라벨 검증
  assert.deepEqual(REALTIME_PHASE_LABELS, {
    stopped: '미연결',
    connecting: '연결 중',
    reconciling: 'REST 대조 필요',
    ready: 'REST 대조 완료',
    disconnected: '수신 중단',
    error: '오류',
  });
  assert.equal(Object.isFrozen(REALTIME_PHASE_LABELS), true);

  // 각 페이지 헬퍼 재노출이 단일 SSOT 객체 참조인지 확인
  assert.equal(DASHBOARD_REALTIME_PHASE_LABELS, REALTIME_PHASE_LABELS);
  assert.equal(PAPER_REALTIME_PHASE_LABELS, REALTIME_PHASE_LABELS);
  assert.equal(DESIGN_REALTIME_PHASE_LABELS, REALTIME_PHASE_LABELS);

  // 축약·가이드·접두 파생 맵 검증
  assert.equal(REALTIME_PHASE_COMPACT_LABELS.reconciling, '대조 필요');
  assert.equal(REALTIME_PHASE_COMPACT_LABELS.ready, '대조 완료');
  assert.equal(REALTIME_PHASE_GUIDE_LABELS.ready, '대조 완료');
  assert.equal(REALTIME_PHASE_GUIDE_LABELS.disconnected, '연결 끊김');
  assert.equal(REALTIME_PHASE_PREFIXED_LABELS.ready, '실시간 정상');
  assert.equal(REALTIME_PHASE_PREFIXED_LABELS.reconciling, 'REST 대조 필요');

  // 모든 맵이 6개 단계 전부를 빈 문자열 없이 포함하는지 확인
  for (const labels of [
    REALTIME_PHASE_LABELS,
    REALTIME_PHASE_COMPACT_LABELS,
    REALTIME_PHASE_GUIDE_LABELS,
    REALTIME_PHASE_PREFIXED_LABELS,
  ]) {
    for (const phase of allPhases) {
      assert.ok(labels[phase] && labels[phase].length > 0, `phase=${phase} 라벨이 비어 있으면 안 됩니다`);
    }
  }

  // getRealtimePhaseLabel 안전 폴백 검증
  assert.equal(getRealtimePhaseLabel('ready'), 'REST 대조 완료');
  assert.equal(getRealtimePhaseLabel('ready', '미확인', REALTIME_PHASE_COMPACT_LABELS), '대조 완료');
  assert.equal(getRealtimePhaseLabel(null), '상태 미확인');
  assert.equal(getRealtimePhaseLabel(undefined, '미확인'), '미확인');
});
