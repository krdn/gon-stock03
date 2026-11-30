import { useEffect, useId, useRef, useState } from 'react';
import { HelpCircle } from 'lucide-react';

/**
 * 마우스 hover·클릭·키보드 focus로 열고 `Escape`·외부 클릭으로 닫을 수 있는
 * 트레이딩 인라인 용어/위험 안내 툴팁 컴포넌트.
 * 숙련자 간소화 모드(`compact === true`)에서는 렌더링하지 않는다.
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
  const containerRef = useRef<HTMLSpanElement>(null);
  const tooltipId = useId();

  const open = !compact && !dismissed && (pinned || hovered || focused);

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
        <HelpCircle size={13} aria-hidden="true" />
      </button>
      {open && (
        <span id={tooltipId} role="tooltip" className="trade-tooltip-popover">
          {title && <strong>{title}</strong>}
          <span>{content}</span>
        </span>
      )}
    </span>
  );
}
