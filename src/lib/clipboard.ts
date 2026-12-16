/** 클립보드 복사 시도 결과. */
export type CopyToClipboardResult =
  | { ok: true; method: 'clipboard' | 'execCommand' }
  | { ok: false; reason: 'unavailable' | 'failed' };

/** 클립보드 복사 옵션. */
export interface CopyToClipboardOptions {
  /**
   * `navigator.clipboard.writeText`를 사용할 수 없을 때
   * 임시 `<textarea>` + `document.execCommand('copy')` 폴백을 시도할지 여부.
   * 기본값은 `false`이며, 레거시 폴백이 필요한 호출부에서만 `true`로 지정한다.
   */
  fallbackExecCommand?: boolean;
}

/**
 * 텍스트를 브라우저 클립보드에 안전하게 복사하고 상세 결과를 반환한다.
 *
 * - `navigator.clipboard.writeText` 미지원·권한 거부·예외 상황에서 throw하지 않는다.
 * - 미지원(`unavailable`)과 복사 실패(`failed`)를 구분해 호출부가 기존 안내 문구를 그대로 유지할 수 있게 한다.
 */
export async function copyToClipboardWithResult(
  text: string,
  options?: CopyToClipboardOptions,
): Promise<CopyToClipboardResult> {
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return { ok: true, method: 'clipboard' };
    } catch {
      return { ok: false, reason: 'failed' };
    }
  }

  if (
    options?.fallbackExecCommand &&
    typeof document !== 'undefined' &&
    typeof document.execCommand === 'function'
  ) {
    let textarea: HTMLTextAreaElement | null = null;
    try {
      textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', 'true');
      if (textarea.style) {
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
      }
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand('copy');
      return copied ? { ok: true, method: 'execCommand' } : { ok: false, reason: 'failed' };
    } catch {
      return { ok: false, reason: 'failed' };
    } finally {
      if (textarea) {
        if (textarea.parentNode) {
          textarea.parentNode.removeChild(textarea);
        } else if (typeof textarea.remove === 'function') {
          textarea.remove();
        }
      }
    }
  }

  return { ok: false, reason: 'unavailable' };
}

/**
 * 텍스트를 브라우저 클립보드에 안전하게 복사하고 성공 여부(`boolean`)를 반환한다.
 * 브라우저 미지원·권한 거부·예외 상황에서 예외를 던지지 않고 `false`를 반환한다.
 */
export async function copyToClipboard(
  text: string,
  options?: CopyToClipboardOptions,
): Promise<boolean> {
  const result = await copyToClipboardWithResult(text, options);
  return result.ok;
}
