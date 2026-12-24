/**
 * 전략 스튜디오(`/strategies`) 초보자 온보딩 가이드 · 8개 탭 역할 안내 순수 모듈 단위 테스트.
 * - `localStorage` 정상/비활성/예외 방어, 8개 탭 3묶음 완결성, 8개 탭 역할·안전·권장 배지 계약을 검증한다.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { STUDIO_TABS, type StudioTabId } from '../src/components/research/research-helpers';
import {
  STUDIO_ONBOARDING_STORAGE_KEY,
  STUDIO_TAB_GROUPS,
  STUDIO_TAB_GUIDES,
  buildEasyStrategiesHref,
  getStudioTabGuide,
  readStudioOnboardingOpen,
  writeStudioOnboardingOpen,
  type StorageLike,
} from '../src/components/research/studio-onboarding';
import { easyStrategiesScreenSpec, screens } from '../src/specs';

/** 메모리 기반 테스트용 Storage 구현체. */
function makeMemoryStorage(initial: Record<string, string> = {}): StorageLike {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

test('온보딩 스토리지: 최초 방문은 펼침(true), 닫기 저장 후 재조회 시 접힘(false), 다시 열기 시 펼침(true)', () => {
  const storage = makeMemoryStorage();
  assert.equal(readStudioOnboardingOpen(storage), true);

  assert.equal(writeStudioOnboardingOpen(false, storage), true);
  assert.equal(storage.getItem(STUDIO_ONBOARDING_STORAGE_KEY), '1');
  assert.equal(readStudioOnboardingOpen(storage), false);

  assert.equal(writeStudioOnboardingOpen(true, storage), true);
  assert.equal(storage.getItem(STUDIO_ONBOARDING_STORAGE_KEY), '0');
  assert.equal(readStudioOnboardingOpen(storage), true);
});

test('온보딩 스토리지: 비활성(null) 또는 SecurityError·QuotaExceededError 발생 시 예외 없이 안전하게 동작한다', () => {
  assert.equal(readStudioOnboardingOpen(null), true);
  assert.equal(writeStudioOnboardingOpen(false, null), false);

  const throwingStorage: StorageLike = {
    getItem() {
      throw new Error('SecurityError: storage blocked');
    },
    setItem() {
      throw new Error('QuotaExceededError: storage full');
    },
  };
  assert.equal(readStudioOnboardingOpen(throwingStorage), true);
  assert.equal(writeStudioOnboardingOpen(false, throwingStorage), false);
  assert.equal(writeStudioOnboardingOpen(true, throwingStorage), false);
});

test('8개 탭 3묶음 한눈에 지도(STUDIO_TAB_GROUPS)가 전체 STUDIO_TABS를 중복·누락 없이 정확히 포함한다', () => {
  assert.equal(STUDIO_TAB_GROUPS.length, 3);
  assert.deepEqual(
    STUDIO_TAB_GROUPS.map(g => g.id),
    ['daily', 'factory', 'observation'],
  );

  // ① 매일 쓰는 2개 탭
  assert.deepEqual(
    STUDIO_TAB_GROUPS[0].tabs.map(t => t.id),
    ['overview', 'operations'],
  );
  // ② 공장 5개 탭 (순서 + 화살표 표시 + 평소엔 안 보셔도 됩니다 안내)
  assert.deepEqual(
    STUDIO_TAB_GROUPS[1].tabs.map(t => t.id),
    ['evolution', 'genomes', 'guardrails', 'validation', 'arena'],
  );
  assert.equal(STUDIO_TAB_GROUPS[1].showFlowArrows, true);
  assert.ok(STUDIO_TAB_GROUPS[1].subtitle.includes('평소엔 안 보셔도 됩니다'));
  // ③ 별도 관찰실 (AI Alpha Lab + 관찰 전용 · 주문 0건)
  assert.deepEqual(
    STUDIO_TAB_GROUPS[2].tabs.map(t => t.id),
    ['ai-alpha'],
  );
  assert.ok(STUDIO_TAB_GROUPS[2].subtitle.includes('관찰 전용 · 주문 0건'));

  // 8개 탭 전체 집합 일치 검증
  const groupedIds = STUDIO_TAB_GROUPS.flatMap(g => g.tabs.map(t => t.id));
  const studioIds = STUDIO_TABS.map(t => t.id);
  assert.equal(groupedIds.length, studioIds.length);
  assert.deepEqual(new Set(groupedIds), new Set(studioIds));
});

test('8개 탭 역할 안내 바(STUDIO_TAB_GUIDES)가 모든 탭에 한국어 비유·안전 배지·권장 배지를 빠짐없이 정의한다', () => {
  const validSafety = new Set(['읽기·실험 전용 · 주문 0건', 'DEMO·모의 조작 · 실거래 잠금']);
  const validRec = new Set(['매일 추천', '관찰용', '심화 연구용']);

  for (const tab of STUDIO_TABS) {
    const guide = getStudioTabGuide(tab.id);
    assert.equal(guide.tabId, tab.id);
    assert.equal(guide.title, tab.label);
    assert.ok(guide.analogy.trim().length >= 12, `${tab.id} 비유 문장이 너무 짧습니다.`);
    assert.ok(validSafety.has(guide.safetyLabel), `${tab.id} 안전 배지 불일치`);
    assert.ok(validRec.has(guide.recommendationLabel), `${tab.id} 권장 배지 불일치`);
  }

  // 안전 배지 구분: 연구·관찰 6개 탭은 읽기·실험 전용(주문 0건), 개요·운영 전략 2개 탭은 DEMO·모의 조작(실거래 잠금)
  const readOnlyTabs: StudioTabId[] = ['evolution', 'genomes', 'guardrails', 'validation', 'arena', 'ai-alpha'];
  for (const id of readOnlyTabs) {
    assert.equal(STUDIO_TAB_GUIDES[id].safetyLabel, '읽기·실험 전용 · 주문 0건');
  }
  assert.equal(STUDIO_TAB_GUIDES.overview.safetyLabel, 'DEMO·모의 조작 · 실거래 잠금');
  assert.equal(STUDIO_TAB_GUIDES.operations.safetyLabel, 'DEMO·모의 조작 · 실거래 잠금');

  // 권장 수준 구분
  assert.equal(STUDIO_TAB_GUIDES.overview.recommendationLabel, '매일 추천');
  assert.equal(STUDIO_TAB_GUIDES.operations.recommendationLabel, '매일 추천');
  assert.equal(STUDIO_TAB_GUIDES['ai-alpha'].recommendationLabel, '관찰용');
  assert.equal(STUDIO_TAB_GUIDES.evolution.recommendationLabel, '심화 연구용');
});

test('쉬운 전략 이동 경로 생성과 screens 15개 불변식이 유지된다', () => {
  assert.equal(buildEasyStrategiesHref('demo'), '/strategies-easy?environment=demo');
  assert.equal(buildEasyStrategiesHref('kis-paper'), '/strategies-easy?environment=kis-paper');
  assert.equal(screens.length, 15);
  assert.equal(easyStrategiesScreenSpec.id, 'strategies-easy');
  assert.equal(easyStrategiesScreenSpec.group, '전략 연구');
});
