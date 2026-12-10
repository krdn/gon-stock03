import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';

interface AnalystChartModalProps {
  open: boolean;
  title: string;
  onClose: () => void;
  triggerRef?: React.RefObject<HTMLButtonElement | null>;
  children: ReactNode;
}

/**
 * 애널리스트 차트 전체화면 확대 모달 (`Escape` 닫기 및 트리거 버튼 포커스 복귀 지원).
 */
export function AnalystChartModal({
  open,
  title,
  onClose,
  triggerRef,
  children,
}: AnalystChartModalProps) {
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      closeBtnRef.current?.focus();
    } else if (wasOpenRef.current) {
      wasOpenRef.current = false;
      triggerRef?.current?.focus();
    }
  }, [open, triggerRef]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="ac-modal-backdrop"
      role="presentation"
      onMouseDown={e => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="ac-modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid="analyst-chart-fullscreen-modal"
      >
        <div className="ac-modal-head">
          <h3>{title}</h3>
          <button
            ref={closeBtnRef}
            type="button"
            className="button secondary small-button ac-modal-close-btn"
            aria-label="전체화면 차트 닫기"
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
            닫기 (Esc)
          </button>
        </div>
        <div className="ac-modal-body">{children}</div>
      </div>
    </div>
  );
}
