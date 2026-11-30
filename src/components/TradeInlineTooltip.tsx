import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { HelpCircle } from 'lucide-react';

/**
 * 마우스 hover·클릭·키보드 focus로 열고 `Escape`·외부 클릭으로 닫을 수 있는
 * 트레이딩 인라인 용어/위험 안내 툴팁 컴포넌트.
 * 숙련자 간소화 모드(`compact === true`)에서는 렌더링하지 않으며,
 * 좁은 뷰포트(320px~)에서도 팝오버가 화면 밖으로 잘리지 않도록 위치를 자동 보정한다.
 */
export function TradeInlineTooltip({
  label,
  title,
  content,
  compact = false,
  align = 'left',
}: {
  label: string;
  title?: string;
  content: string;
  compact?: boolean;
  align?: 'left' | 'right';
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [shiftX, setShiftX] = useState(0);
  const containerRef = useRef<HTMLSpanElement>(null);
  const popoverRef = useRef<HTMLSpanElement>(null);
  const tooltipId = useId();

  const open = !compact && !dismissed && (pinned || hovered || focused);

  // hover로만 열린 툴팁도 Escape 키로 즉시 닫을 수 있도록 전역 keydown 처리
  useEffect(() => {
    if (!open) return;
    function handleWindowKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setPinned(false);
        setHovered(false);
        setDismissed(true);
      }
    }
    window.addEventListener('keydown', handleWindowKeyDown, true);
    return () => window.removeEventListener('keydown', handleWindowKeyDown, true);
  }, [open]);

  useEffect(() => {
    if (!pinned) return;
    function handleOutside(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setPinned(false);
      }
    }
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [pinned]);

  useEffect(() => {
    if (compact) {
      setPinned(false);
      setHovered(false);
      setFocused(false);
    }
  }, [compact]);

  // 320px 등 좁은 뷰포트에서 팝오버가 좌/우 경계 밖으로 잘리지 않도록 수평 이동 보정
  useLayoutEffect(() => {
    if (!open) {
      setShiftX(0);
      return;
    }
    function clampToViewport() {
      const el = popoverRef.current;
      if (!el) return;
      el.style.transform = 'translateX(0px)';
      const rect = el.getBoundingClientRect();
      const margin = 12;
      const vw = window.innerWidth;
      let delta = 0;
      if (rect.right > vw - margin) {
        delta = (vw - margin) - rect.right;
      }
      if (rect.left + delta < margin) {
        delta = margin - rect.left;
      }
      const nextShift = Math.round(delta) || 0;
      // 이전 shiftX와 동일해 React 리렌더가 생략되더라도 측정용 임시 초기화를 덮어쓰도록 DOM transform을 즉시 동기화
      el.style.transform = nextShift !== 0 ? `translateX(${nextShift}px)` : '';
      setShiftX(nextShift);
    }
    clampToViewport();
    window.addEventListener('resize', clampToViewport);
    return () => window.removeEventListener('resize', clampToViewport);
  }, [open, align]);

  if (compact) return null;

  return (
    <span
      ref={containerRef}
      className={`trade-tooltip-wrap align-${align}`}
      onMouseEnter={() => {
        setDismissed(false);
        setHovered(true);
      }}
      onMouseLeave={() => {
        setHovered(false);
        setDismissed(false);
      }}
    >
      <button
        type="button"
        className={`trade-tooltip-trigger${open ? ' open' : ''}`}
        aria-label={`${label} 도움말`}
        aria-expanded={open}
        aria-describedby={open ? tooltipId : undefined}
        onClick={event => {
          event.stopPropagation();
          setDismissed(false);
          setPinned(prev => !prev);
        }}
        onFocus={() => {
          setDismissed(false);
          setFocused(true);
        }}
        onBlur={() => {
          setFocused(false);
          setDismissed(false);
        }}
        onKeyDown={event => {
          if (event.key === 'Escape' && open) {
            event.preventDefault();
            event.stopPropagation();
            setPinned(false);
            setHovered(false);
            setDismissed(true);
          }
        }}
      >
        <HelpCircle size={14} aria-hidden="true" />
      </button>
      {open && (
        <span
          ref={popoverRef}
          id={tooltipId}
          role="tooltip"
          className="trade-tooltip-popover"
          style={shiftX !== 0 ? { transform: `translateX(${shiftX}px)` } : undefined}
        >
          {title && <strong>{title}</strong>}
          <span>{content}</span>
        </span>
      )}
    </span>
  );
}
