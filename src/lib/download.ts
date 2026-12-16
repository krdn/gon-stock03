/**
 * 브라우저 내부 메모리 Blob으로 로컬 텍스트 파일을 내려받는다(서버 요청 0건).
 *
 * - 다운로드 직후 임시 `<a>` 요소를 DOM에서 제거한다.
 * - 브라우저가 파일 저장을 시작할 수 있도록 지연(`revokeDelayMs`, 기본 1,000ms) 후 Object URL을 해제한다.
 * - `link.click()` 도중 예외가 발생하더라도 DOM 정리와 URL 해제 예약을 보장한다.
 */
export function downloadLocalFile(
  filename: string,
  content: string,
  mimeType: string,
  revokeDelayMs = 1000,
): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  if (link.style) {
    link.style.display = 'none';
  }
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    if (link.parentNode) {
      link.parentNode.removeChild(link);
    } else if (typeof link.remove === 'function') {
      link.remove();
    }
    const schedule =
      typeof window !== 'undefined' && typeof window.setTimeout === 'function'
        ? window.setTimeout.bind(window)
        : setTimeout;
    schedule(() => URL.revokeObjectURL(url), revokeDelayMs);
  }
}
