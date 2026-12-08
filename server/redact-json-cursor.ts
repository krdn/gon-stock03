/**
 * JSON 직렬화 깊이·구조 컨테이너 중첩 단방향 O(N) 커서 (`server/redact-json-cursor.ts`).
 *
 * `server/redact.ts`의 선형 인증 스캐너가 평문(`0`), 단일 JSON 문자열(`1`), 이중 직렬화 JSON 문자열(`2`)을
 * 역추적 없이 구분할 수 있도록 상태 머신을 독립 모듈로 제공한다(순환 의존 0).
 */

/**
 * JSON 문자열 직렬화(이스케이프) 깊이.
 * - `0`: 평문 원문(JSON 문자열 외부)
 * - `1`: 1회 `JSON.stringify`된 JSON 문자열 리터럴 내부(compact·pretty-print 멀티라인 객체/배열의 키·값, 루트 JSON 문자열 모두 포함)
 * - `2`: 2회 `JSON.stringify`된 이중 직렬화 JSON 문자열 내부(예: `JSON.stringify(JSON.stringify(...))`, `{ wrapped: JSON.stringify(...) }`)
 *
 * 참고: 객체/배열의 구조적 중첩 깊이(`{`/`[` 중첩 수)는 직렬화 깊이와 별개로 `JsonDepthCursor.containerDepth`에서 추적한다.
 * 중첩된 단일 직렬화 JSON(`{ "a": { "msg": "..." } }`)의 문자열 값은 컨테이너 중첩 깊이가 `2`이지만
 * 이스케이프 레벨(직렬화 깊이)은 여전히 `1`이다.
 */
export type JsonDepth = 0 | 1 | 2;

const JSON_PHASE_ROOT = 0;
const JSON_PHASE_AFTER_OPEN = 1;
const JSON_PHASE_AFTER_KEY = 2;
const JSON_PHASE_AFTER_COLON = 3;
const JSON_PHASE_AFTER_COMMA = 4;
const JSON_PHASE_AFTER_VALUE = 5;

function isJsonDelimiterCode(ch: number): boolean {
  return (
    ch === 32 /* ' ' */ ||
    ch === 9 /* '\t' */ ||
    ch === 10 /* '\n' */ ||
    ch === 13 /* '\r' */ ||
    ch === 44 /* ',' */ ||
    ch === 125 /* '}' */ ||
    ch === 93 /* ']' */
  );
}

function isJsonNumberContCode(ch: number): boolean {
  return (
    (ch >= 48 && ch <= 57) /* '0'-'9' */ ||
    ch === 46 /* '.' */ ||
    ch === 101 /* 'e' */ ||
    ch === 69 /* 'E' */ ||
    ch === 43 /* '+' */ ||
    ch === 45 /* '-' */
  );
}

function isJsonNonStringLiteralChar(ch: number): boolean {
  return (
    isJsonNumberContCode(ch) ||
    ch === 116 /* 't' */ ||
    ch === 114 /* 'r' */ ||
    ch === 117 /* 'u' */ ||
    ch === 102 /* 'f' */ ||
    ch === 97 /* 'a' */ ||
    ch === 108 /* 'l' */ ||
    ch === 115 /* 's' */ ||
    ch === 110 /* 'n' */
  );
}

/**
 * 줄 시작(`atLineStart`)의 `"`가 유효한 루트 JSON 문자열(`JSON.stringify("...")` / `JSON.stringify(JSON.stringify(...))`)인지
 * 해당 물리 행 끝까지 단방향 O(lineLen)으로 검증한다.
 * 줄당 최대 1회만 호출되므로 전체 입력에 대한 누적 비용은 O(N) 이하를 보장한다.
 */
function isValidRootJsonStringAt(text: string, openQuotePos: number): boolean {
  const len = text.length;
  let i = openQuotePos + 1;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 10 /* '\n' */ || ch === 13 /* '\r' */) {
      break;
    }
    if (ch === 92 /* '\\' */) {
      if (i + 1 >= len) {
        break;
      }
      const next = text.charCodeAt(i + 1);
      if (next === 10 /* '\n' */ || next === 13 /* '\r' */) {
        break;
      }
      i += 2;
      continue;
    }
    if (ch === 34 /* '"' */) {
      let j = i + 1;
      while (j < len) {
        const tail = text.charCodeAt(j);
        if (tail === 32 /* ' ' */ || tail === 9 /* '\t' */) {
          j += 1;
          continue;
        }
        return tail === 10 /* '\n' */ || tail === 13 /* '\r' */;
      }
      return true;
    }
    i += 1;
  }
  // 닫는 '"' 없이 개행/EOF에 도달한 절단된 직렬화 JSON 루트 문자열("{... / "[... / "\"...)만 허용
  if (openQuotePos + 1 < len) {
    const firstInner = text.charCodeAt(openQuotePos + 1);
    return firstInner === 123 /* '{' */ || firstInner === 91 /* '[' */ || firstInner === 92 /* '\\' */;
  }
  return false;
}

/**
 * 평문 `key="{\"...\"}"`처럼 `=` 직후에 이중 직렬화 JSON 문자열이 시작하는지 O(1)로 확인한다.
 */
function isSerializedJsonAfterEquals(text: string, openQuotePos: number): boolean {
  const len = text.length;
  if (openQuotePos + 2 >= len) return false;
  const c1 = text.charCodeAt(openQuotePos + 1);
  const c2 = text.charCodeAt(openQuotePos + 2);
  if (c1 === 123 /* '{' */) {
    return c2 === 92 /* '\\' */ || c2 === 125 /* '}' */;
  }
  if (c1 === 91 /* '[' */) {
    return c2 === 92 /* '\\' */ || c2 === 93 /* ']' */ || c2 === 123 /* '{' */ || c2 === 91 /* '[' */;
  }
  if (c1 === 92 /* '\\' */) {
    return c2 === 34 /* '"' */;
  }
  return false;
}

/**
 * 컨테이너 내부(`expectsKey || expectsValue`)의 여는 `"`가 유효한 JSON 키/값 문자열인지
 * 첫 비이스케이프 닫는 `"`와 직후 RFC 8259 구조 토큰까지 단방향으로 검증한다(#371 R2 Major 1).
 *
 * - 문자열 내부 원시 개행(`\n`/`\r`)은 즉시 `false`를 반환한다(미닫힘 문자열).
 * - 닫는 `"` 없이 순수 EOF에 도달하거나 닫는 `"` 뒤 공백만 남고 EOF에 도달한 경우(길이 상한 윈도우 절단)는 `true`를 반환한다.
 * - 닫는 `"` 뒤 첫 비공백 문자가 `expectsKey`면 `:`, `expectsValue`면 `,` 또는 매칭 닫힘(`}`/`]`)일 때만 `true`를 반환한다.
 * - 본문 `(openQuotePos, closeQuotePos)` 내부의 `"`는 모두 홀수 백슬래시 뒤 `\"`이며, `!inL1`에서 `\`가 즉시 `resetContainers()`를
 *   수행하므로 후속 호출은 `closeQuotePos` 이후에서만 가능하다. 후행 공백 구간도 `"`를 포함하지 않으므로 누적 비용은 엄격히 `<= 2N` (`O(N)`)이다.
 */
function isValidContainerJsonStringAt(
  text: string,
  openQuotePos: number,
  expectsKey: boolean,
  containerTop: number,
): boolean {
  const len = text.length;
  let i = openQuotePos + 1;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 10 /* '\n' */ || ch === 13 /* '\r' */) {
      return false;
    }
    if (ch === 92 /* '\\' */) {
      if (i + 1 >= len) {
        return true;
      }
      const next = text.charCodeAt(i + 1);
      if (next === 10 /* '\n' */ || next === 13 /* '\r' */) {
        return false;
      }
      i += 2;
      continue;
    }
    if (ch === 34 /* '"' */) {
      let j = i + 1;
      while (j < len) {
        const tail = text.charCodeAt(j);
        if (
          tail === 32 /* ' ' */ ||
          tail === 9 /* '\t' */ ||
          tail === 10 /* '\n' */ ||
          tail === 13 /* '\r' */
        ) {
          j += 1;
          continue;
        }
        if (expectsKey) {
          return tail === 58 /* ':' */;
        }
        const closingBracket = containerTop === 123 /* '{' */ ? 125 /* '}' */ : 93 /* ']' */;
        return tail === 44 /* ',' */ || tail === closingBracket;
      }
      return true;
    }
    i += 1;
  }
  return true;
}

function isJsonHexDigitCode(ch: number): boolean {
  return (
    (ch >= 48 && ch <= 57) /* '0'-'9' */ ||
    (ch >= 65 && ch <= 70) /* 'A'-'F' */ ||
    (ch >= 97 && ch <= 102) /* 'a'-'f' */
  );
}

/**
 * L1 JSON 문자열 시작 직후의 `\"`가 유효한 L2 루트 JSON 문자열(`JSON.stringify(JSON.stringify("..."))` 등)인지
 * 현재 L1 문자열 경계까지 단방향 스캔으로 확인한다. L1 문자열당 최대 1회 호출되므로 전체 누적 O(N) 이하를 보장한다.
 * 원시 개행·L1 닫는 `"`·조기 `\"` 뒤 비종료 문자·비-L2 백슬래시 시퀀스(홀수 백슬래시 또는 비-RFC 8259 이스케이프) 없이
 * 순수 EOF에 도달한 경우(`redactSensitive` 길이 상한 윈도우 절단)는 절단된 L2 루트 문자열로 허용한다(#371 R2 Major 2·R3 Minor 1).
 */
function isValidL2RootJsonStringAt(text: string, openQuotePos: number): boolean {
  const len = text.length;
  let i = openQuotePos + 1;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 10 /* '\n' */ || ch === 13 /* '\r' */ || ch === 34 /* '"' */) {
      return false;
    }
    if (ch === 92 /* '\\' */) {
      let bsEnd = i;
      while (bsEnd < len && text.charCodeAt(bsEnd) === 92) bsEnd += 1;
      const bs = bsEnd - i;
      if (bsEnd >= len) return true;
      const after = text.charCodeAt(bsEnd);
      if (after === 34 /* '"' */) {
        if (bs % 2 === 0) {
          return false;
        }
        if (bs % 4 === 1) {
          let j = bsEnd + 1;
          while (j < len) {
            const c = text.charCodeAt(j);
            if (c === 32 /* ' ' */ || c === 9 /* '\t' */) {
              j += 1;
              continue;
            }
            if (
              c === 92 /* '\\' */ &&
              j + 1 < len &&
              (text.charCodeAt(j + 1) === 110 /* 'n' */ ||
                text.charCodeAt(j + 1) === 114 /* 'r' */ ||
                text.charCodeAt(j + 1) === 116 /* 't' */)
            ) {
              j += 2;
              continue;
            }
            return c === 34 /* '"' */;
          }
          return true;
        }
        i = bsEnd + 1;
        continue;
      }
      if (after === 10 /* '\n' */ || after === 13 /* '\r' */) {
        return false;
      }
      // 유효한 L2 JSON 문자열(JSON.stringify(JSON.stringify(s))) 본문에서 비따옴표 문자 앞 연속 백슬래시는
      // bs % 4 === 0(원본 리터럴 '\' m개 -> L2 4m개)이거나,
      // bs % 4 === 2이면서 RFC 8259 단일 이스케이프('/', 'b', 'f', 'n', 'r', 't', 'uXXXX')일 때만 가능하다(#371 R3 Minor 1).
      if (bs % 2 === 1) {
        return false;
      }
      if (bs % 4 === 2) {
        if (
          after === 47 /* '/' */ ||
          after === 98 /* 'b' */ ||
          after === 102 /* 'f' */ ||
          after === 110 /* 'n' */ ||
          after === 114 /* 'r' */ ||
          after === 116 /* 't' */
        ) {
          i = bsEnd + 1;
          continue;
        }
        if (after === 117 /* 'u' */) {
          for (let k = 1; k <= 4; k += 1) {
            if (bsEnd + k >= len) {
              return true;
            }
            if (!isJsonHexDigitCode(text.charCodeAt(bsEnd + k))) {
              return false;
            }
          }
          i = bsEnd + 5;
          continue;
        }
        return false;
      }
      i = bsEnd + 1;
      continue;
    }
    i += 1;
  }
  return true;
}

/**
 * 입력 문자열을 단방향 O(N)으로 따라가며 각 앵커 시작 위치의 JSON 직렬화 깊이(`JsonDepth`: 0=원문, 1=JSON, 2=이중 JSON)와
 * 구조적 컨테이너 중첩(`{`/`[`)을 추적한다(R8-M3·#371).
 *
 * - compact JSON 객체/배열, pretty-printed 멀티라인 JSON(LF/CRLF·중첩 `{`/`[`), 루트 JSON 문자열(`JSON.stringify("...")`) 모두
 *   동일 문자열 값 위치에서 일관되게 직렬화 깊이 `1`(이중 직렬화 시 `2`)을 반환한다.
 * - 미닫힘 문자열(`"`)은 개행(`\n`/`\r\n`)에서 즉시 전체 상태를 리셋해 평문 선행 미닫힘 `"`의 오염 전파를 차단한다.
 * - 손상된 NDJSON 행(미닫힘 문자열 또는 미닫힘 `{`/`[` 뒤 평문/새 루트 JSON 시작)은 RFC 8259 구조 문법 검증으로
 *   즉시 컨테이너 스택을 리셋해 다음 행의 깊이 드리프트를 방지한다.
 * - `"`가 없는 입력은 O(1) 즉시 `0`을 반환한다.
 */
export class JsonDepthCursor {
  private readonly text: string;
  private readonly enabled: boolean;
  private pos = 0;
  private inL1 = false;
  private inL2 = false;
  private l1IsKey = false;
  private l1OpenPos = -1;
  private pendingBs = 0;
  private l1ContainerDepth = 0;
  private l1LastNonWsCode = 0;
  private containerStack: number[] = [];
  private phase = JSON_PHASE_ROOT;
  private literalTarget = '';
  private literalIdx = 0;
  private inNumber = false;
  private lastNonWsCode = 0;
  private atLineStart = true;

  constructor(text: string) {
    this.text = text;
    this.enabled = text.includes('"');
  }

  /**
   * 현재 커서 위치에서 열려 있는 최상위(L0) JSON 구조 컨테이너(`{`/`[`) 중첩 깊이.
   */
  get containerDepth(): number {
    return this.containerStack.length;
  }

  private resetAll(): void {
    this.pos = 0;
    this.inL1 = false;
    this.inL2 = false;
    this.l1IsKey = false;
    this.l1OpenPos = -1;
    this.pendingBs = 0;
    this.l1ContainerDepth = 0;
    this.l1LastNonWsCode = 0;
    this.containerStack.length = 0;
    this.phase = JSON_PHASE_ROOT;
    this.literalTarget = '';
    this.literalIdx = 0;
    this.inNumber = false;
    this.lastNonWsCode = 0;
    this.atLineStart = true;
  }

  depthAt(target: number): JsonDepth {
    if (!this.enabled) return 0;
    const text = this.text;
    const clampedTarget = target < 0 ? 0 : target > text.length ? text.length : target;
    if (clampedTarget < this.pos) {
      this.resetAll();
    }

    let pos = this.pos;
    let inL1 = this.inL1;
    let inL2 = this.inL2;
    let l1IsKey = this.l1IsKey;
    let l1OpenPos = this.l1OpenPos;
    let pendingBs = this.pendingBs;
    let l1ContainerDepth = this.l1ContainerDepth;
    let l1LastNonWsCode = this.l1LastNonWsCode;
    const containerStack = this.containerStack;
    let phase = this.phase;
    let literalTarget = this.literalTarget;
    let literalIdx = this.literalIdx;
    let inNumber = this.inNumber;
    let lastNonWsCode = this.lastNonWsCode;
    let atLineStart = this.atLineStart;

    const resetContainers = (): void => {
      containerStack.length = 0;
      phase = JSON_PHASE_ROOT;
      literalTarget = '';
      literalIdx = 0;
      inNumber = false;
    };

    while (pos < clampedTarget) {
      const ch = text.charCodeAt(pos);

      if (inL1) {
        if (ch === 10 /* '\n' */ || ch === 13 /* '\r' */) {
          // JSON 문자열 내부의 원시 개행은 문법 위반(미닫힘 문자열)이므로 컨테이너 포함 전체 상태를 즉시 리셋한다.
          inL1 = false;
          inL2 = false;
          l1IsKey = false;
          l1OpenPos = -1;
          pendingBs = 0;
          l1ContainerDepth = 0;
          l1LastNonWsCode = 0;
          resetContainers();
          lastNonWsCode = 0;
          atLineStart = true;
          pos += 1;
          continue;
        }
        if (ch === 92 /* '\\' */) {
          pendingBs += 1;
          pos += 1;
          continue;
        }

        const bs = pendingBs;
        pendingBs = 0;

        if (ch === 34 /* '"' */) {
          if (bs % 2 === 0) {
            // 짝수 백슬래시 뒤 '"'는 L1 JSON 문자열의 닫는 따옴표
            inL1 = false;
            inL2 = false;
            l1OpenPos = -1;
            l1ContainerDepth = 0;
            l1LastNonWsCode = 0;
            if (containerStack.length > 0) {
              phase = l1IsKey ? JSON_PHASE_AFTER_KEY : JSON_PHASE_AFTER_VALUE;
            }
            l1IsKey = false;
            lastNonWsCode = 34;
          } else if (inL2) {
            // L2 닫는 따옴표는 bs % 4 === 1 ('\"', '\\\\\"', ...); bs % 4 === 3 ('\\\"')은 L2 내부 이스케이프 따옴표
            if (bs % 4 === 1) {
              inL2 = false;
              l1LastNonWsCode = 34;
            }
          } else if (bs === 1) {
            if (
              l1ContainerDepth > 0 &&
              (l1LastNonWsCode === 123 /* '{' */ ||
                l1LastNonWsCode === 91 /* '[' */ ||
                l1LastNonWsCode === 58 /* ':' */ ||
                l1LastNonWsCode === 44 /* ',' */)
            ) {
              inL2 = true;
            } else if (pos - 1 === l1OpenPos + 1 && isValidL2RootJsonStringAt(text, pos)) {
              inL2 = true;
            } else {
              l1LastNonWsCode = 34;
            }
          }
          pos += 1;
          continue;
        }

        if (inL2) {
          // L2 문자열 내부에 원시 L2 제어문자('\n'/'\r'/'\t', 홀수 백슬래시)가 나타나면 미닫힘/비-L2 문자열로 간주하고 L1 깊이로 복구한다(#371 R2 Minor 1).
          if (
            bs % 2 === 1 &&
            (ch === 110 /* 'n' */ || ch === 114 /* 'r' */ || ch === 116 /* 't' */)
          ) {
            inL2 = false;
            l1ContainerDepth = 0;
            l1LastNonWsCode = 0;
          }
          pos += 1;
          continue;
        }

        // inL1 && !inL2: L1 내부 이스케이프 공백(\n, \r, \t)은 직전 구조 문자를 덮어쓰지 않고 건너뛴다.
        if (bs === 1 && (ch === 110 /* 'n' */ || ch === 114 /* 'r' */ || ch === 116 /* 't' */)) {
          pos += 1;
          continue;
        }
        if (bs === 0 && (ch === 32 /* ' ' */ || ch === 9 /* '\t' */)) {
          pos += 1;
          continue;
        }

        if (bs % 2 === 0) {
          if (ch === 123 /* '{' */ || ch === 91 /* '[' */) {
            if (l1ContainerDepth > 0 && l1LastNonWsCode === 123 /* '{' */) {
              // 객체 여는 '{' 직후에 '{'/'['가 오면 유효 L2 JSON이 아니므로 L2 컨테이너 추적을 리셋한다.
              l1ContainerDepth = 0;
            } else if (
              l1ContainerDepth > 0 ||
              l1LastNonWsCode === 0 ||
              l1LastNonWsCode === 61 /* '=' */
            ) {
              l1ContainerDepth += 1;
            }
            l1LastNonWsCode = ch;
          } else if (ch === 125 /* '}' */ || ch === 93 /* ']' */) {
            if (l1ContainerDepth > 0) {
              l1ContainerDepth -= 1;
            }
            l1LastNonWsCode = ch;
          } else if (ch === 58 /* ':' */) {
            if (l1ContainerDepth > 0 && l1LastNonWsCode !== 34 /* '"' */) {
              l1ContainerDepth = 0;
            }
            l1LastNonWsCode = ch;
          } else if (ch === 44 /* ',' */) {
            if (
              l1ContainerDepth > 0 &&
              (l1LastNonWsCode === 123 /* '{' */ ||
                l1LastNonWsCode === 91 /* '[' */ ||
                l1LastNonWsCode === 58 /* ':' */ ||
                l1LastNonWsCode === 44 /* ',' */)
            ) {
              l1ContainerDepth = 0;
            }
            l1LastNonWsCode = ch;
          } else {
            if (
              l1ContainerDepth > 0 &&
              (l1LastNonWsCode === 123 /* '{' */ || !isJsonNonStringLiteralChar(ch))
            ) {
              l1ContainerDepth = 0;
            }
            l1LastNonWsCode = ch;
          }
        } else {
          if (l1ContainerDepth > 0) {
            l1ContainerDepth = 0;
          }
          l1LastNonWsCode = 92;
        }
        pos += 1;
        continue;
      }

      // inL1 === false
      if (literalTarget.length > 0) {
        if (literalIdx < literalTarget.length) {
          if (ch === literalTarget.charCodeAt(literalIdx)) {
            literalIdx += 1;
            pos += 1;
            continue;
          }
          resetContainers();
        } else if (isJsonDelimiterCode(ch)) {
          literalTarget = '';
          literalIdx = 0;
          phase = JSON_PHASE_AFTER_VALUE;
        } else {
          resetContainers();
        }
      } else if (inNumber) {
        if (isJsonNumberContCode(ch)) {
          pos += 1;
          continue;
        }
        if (isJsonDelimiterCode(ch)) {
          inNumber = false;
          phase = JSON_PHASE_AFTER_VALUE;
        } else {
          resetContainers();
        }
      }

      if (ch === 10 /* '\n' */ || ch === 13 /* '\r' */) {
        atLineStart = true;
        if (containerStack.length === 0) {
          lastNonWsCode = 0;
        }
        pos += 1;
        continue;
      }
      if (ch === 32 /* ' ' */ || ch === 9 /* '\t' */) {
        pos += 1;
        continue;
      }

      const wasLineStart = atLineStart;
      atLineStart = false;

      if (containerStack.length > 0) {
        const top = containerStack[containerStack.length - 1]!;
        const expectsKey =
          top === 123 /* '{' */ &&
          (phase === JSON_PHASE_AFTER_OPEN || phase === JSON_PHASE_AFTER_COMMA);
        const expectsValue =
          (top === 123 /* '{' */ && phase === JSON_PHASE_AFTER_COLON) ||
          (top === 91 /* '[' */ &&
            (phase === JSON_PHASE_AFTER_OPEN || phase === JSON_PHASE_AFTER_COMMA));

        if (ch === 34 /* '"' */) {
          if (
            (expectsKey || expectsValue) &&
            isValidContainerJsonStringAt(text, pos, expectsKey, top)
          ) {
            inL1 = true;
            inL2 = false;
            l1IsKey = expectsKey;
            l1OpenPos = pos;
            pendingBs = 0;
            l1ContainerDepth = 0;
            l1LastNonWsCode = 0;
            lastNonWsCode = 34;
            pos += 1;
            continue;
          }
          // 비-JSON 평문 미닫힘 '"' 또는 손상된 컨테이너 뒤 새 루트 문자열 시작 복구(#371 R2 Major 1)
          resetContainers();
        } else if (ch === 123 /* '{' */ || ch === 91 /* '[' */) {
          if (expectsValue) {
            containerStack.push(ch);
            phase = JSON_PHASE_AFTER_OPEN;
            lastNonWsCode = ch;
            pos += 1;
            continue;
          }
          // 손상된 컨테이너(예: NDJSON 미닫힘 1행) 뒤 새 루트 객체/배열 시작 복구
          resetContainers();
        } else if (ch === 125 /* '}' */) {
          if (
            top === 123 /* '{' */ &&
            (phase === JSON_PHASE_AFTER_OPEN || phase === JSON_PHASE_AFTER_VALUE)
          ) {
            containerStack.pop();
            phase = containerStack.length > 0 ? JSON_PHASE_AFTER_VALUE : JSON_PHASE_ROOT;
          } else {
            resetContainers();
          }
          lastNonWsCode = 125;
          pos += 1;
          continue;
        } else if (ch === 93 /* ']' */) {
          if (
            top === 91 /* '[' */ &&
            (phase === JSON_PHASE_AFTER_OPEN || phase === JSON_PHASE_AFTER_VALUE)
          ) {
            containerStack.pop();
            phase = containerStack.length > 0 ? JSON_PHASE_AFTER_VALUE : JSON_PHASE_ROOT;
          } else {
            resetContainers();
          }
          lastNonWsCode = 93;
          pos += 1;
          continue;
        } else if (ch === 58 /* ':' */) {
          if (top === 123 /* '{' */ && phase === JSON_PHASE_AFTER_KEY) {
            phase = JSON_PHASE_AFTER_COLON;
          } else {
            resetContainers();
          }
          lastNonWsCode = 58;
          pos += 1;
          continue;
        } else if (ch === 44 /* ',' */) {
          if (phase === JSON_PHASE_AFTER_VALUE) {
            phase = JSON_PHASE_AFTER_COMMA;
          } else {
            resetContainers();
          }
          lastNonWsCode = 44;
          pos += 1;
          continue;
        } else if (expectsValue) {
          if (ch === 116 /* 't' */) {
            literalTarget = 'true';
            literalIdx = 1;
            lastNonWsCode = ch;
            pos += 1;
            continue;
          }
          if (ch === 102 /* 'f' */) {
            literalTarget = 'false';
            literalIdx = 1;
            lastNonWsCode = ch;
            pos += 1;
            continue;
          }
          if (ch === 110 /* 'n' */) {
            literalTarget = 'null';
            literalIdx = 1;
            lastNonWsCode = ch;
            pos += 1;
            continue;
          }
          if (ch === 45 /* '-' */ || (ch >= 48 && ch <= 57)) {
            inNumber = true;
            lastNonWsCode = ch;
            pos += 1;
            continue;
          }
          resetContainers();
          lastNonWsCode = ch;
          pos += 1;
          continue;
        } else {
          resetContainers();
          lastNonWsCode = ch;
          pos += 1;
          continue;
        }
      }

      // containerStack.length === 0 (루트 문맥, 또는 손상 컨테이너 리셋 직후 '{'/'['/'"' 재처리)
      if (ch === 123 /* '{' */ || ch === 91 /* '[' */) {
        containerStack.push(ch);
        phase = JSON_PHASE_AFTER_OPEN;
        lastNonWsCode = ch;
        pos += 1;
        continue;
      }
      if (ch === 34 /* '"' */) {
        if (
          (wasLineStart && isValidRootJsonStringAt(text, pos)) ||
          (lastNonWsCode === 61 /* '=' */ && isSerializedJsonAfterEquals(text, pos))
        ) {
          inL1 = true;
          inL2 = false;
          l1IsKey = false;
          l1OpenPos = pos;
          pendingBs = 0;
          l1ContainerDepth = 0;
          l1LastNonWsCode = 0;
        }
        lastNonWsCode = 34;
        pos += 1;
        continue;
      }
      lastNonWsCode = ch;
      pos += 1;
    }

    this.pos = pos;
    this.inL1 = inL1;
    this.inL2 = inL2;
    this.l1IsKey = l1IsKey;
    this.l1OpenPos = l1OpenPos;
    this.pendingBs = pendingBs;
    this.l1ContainerDepth = l1ContainerDepth;
    this.l1LastNonWsCode = l1LastNonWsCode;
    this.phase = phase;
    this.literalTarget = literalTarget;
    this.literalIdx = literalIdx;
    this.inNumber = inNumber;
    this.lastNonWsCode = lastNonWsCode;
    this.atLineStart = atLineStart;
    return inL2 ? 2 : inL1 ? 1 : 0;
  }
}
