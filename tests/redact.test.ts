import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isSensitiveFieldName,
  redactSensitive,
  redactSensitiveValue,
} from '../server/redact.ts';

// 테스트 전용 합성(더미) 자격증명 상수 — 실제 비밀값 사용 금지
const SYNTH_BASIC_USER_SECRET = 'dXNlcjpzZWNyZXQ='; // "user:secret"
const SYNTH_BASIC_PROXY_SECRET = 'cHJveHk6c2VjcmV0'; // "proxy:secret"
const SYNTH_BASIC_DOUBLE_PAD = 'YWRtaW46cGFzcw=='; // "admin:pass"
const SYNTH_BASIC_SHORT = 'YTpi'; // "a:b"
const SYNTH_BEARER_JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJzeW50aC11c2VyIn0.c3ludGgtc2lnbmF0dXJl';
const SYNTH_DIGEST_USER = 'synth-digest-user';
const SYNTH_DIGEST_NONCE = 'dcd98b7102dd2f0e8b11d0f600bfb0c093';
const SYNTH_DIGEST_RESPONSE = '6629fae49393a05397450978507c4ef1';
const SYNTH_DIGEST_OPAQUE = '5ccc069c403ebaf9f0171e9517f40e41';
const SYNTH_HEX_TOKEN = '9944b09199c62bcf9418ad846dd0e4bbdfc6ee4b';

test('#360-1: Authorization 및 Proxy-Authorization 헤더의 Basic·Bearer·Digest·다중 스킴 전체가 마스킹된다', () => {
  const cases: Array<{ name: string; input: string; forbidden: string[]; preserved?: string[] }> = [
    {
      name: 'Authorization: Basic <base64>',
      input: `Authorization: Basic ${SYNTH_BASIC_USER_SECRET}`,
      forbidden: [SYNTH_BASIC_USER_SECRET, 'Basic'],
    },
    {
      name: 'Proxy-Authorization: Basic <base64>',
      input: `Proxy-Authorization: Basic ${SYNTH_BASIC_PROXY_SECRET}`,
      forbidden: [SYNTH_BASIC_PROXY_SECRET, 'Basic'],
    },
    {
      name: '대소문자 혼용·등호·탭·다중 공백',
      input: `proxy_authorization\t=\t  bAsIc   \t  ${SYNTH_BASIC_PROXY_SECRET}`,
      forbidden: [SYNTH_BASIC_PROXY_SECRET, 'bAsIc'],
    },
    {
      name: 'camelCase proxyAuthorization 헤더',
      input: `proxyAuthorization: BASIC ${SYNTH_BASIC_USER_SECRET}`,
      forbidden: [SYNTH_BASIC_USER_SECRET, 'BASIC'],
    },
    {
      name: 'Authorization: Basic 이중 패딩(==) 및 후속 필드 보존',
      input: `Authorization: Basic ${SYNTH_BASIC_DOUBLE_PAD}, status=401`,
      forbidden: [SYNTH_BASIC_DOUBLE_PAD],
      preserved: ['status=401'],
    },
    {
      name: 'Authorization: Bearer JWT',
      input: `Authorization: Bearer ${SYNTH_BEARER_JWT}`,
      forbidden: [SYNTH_BEARER_JWT, 'Bearer'],
    },
    {
      name: 'Authorization: Digest 다중 파라미터(인용·비인용·쉼표/공백 포함 realm)',
      input: `Authorization: Digest username="${SYNTH_DIGEST_USER}", realm="ACME, Corp Realm", nonce="${SYNTH_DIGEST_NONCE}", uri="/api/orders", qop=auth, nc=00000001, cnonce="0a4f113b", response="${SYNTH_DIGEST_RESPONSE}", opaque="${SYNTH_DIGEST_OPAQUE}"`,
      forbidden: [
        SYNTH_DIGEST_USER,
        'ACME, Corp Realm',
        SYNTH_DIGEST_NONCE,
        SYNTH_DIGEST_RESPONSE,
        SYNTH_DIGEST_OPAQUE,
        '0a4f113b',
      ],
    },
    {
      name: 'Proxy-Authorization: Digest 탭 구분 및 닫히지 않은 따옴표 절단',
      input: `Proxy-Authorization:\tDigest\tusername="${SYNTH_DIGEST_USER}",\tresponse="${SYNTH_DIGEST_RESPONSE}`,
      forbidden: [SYNTH_DIGEST_USER, SYNTH_DIGEST_RESPONSE],
    },
    {
      name: 'Authorization: AWS4-HMAC-SHA256 서명 파라미터 전체',
      input:
        'Authorization: AWS4-HMAC-SHA256 Credential=AKIASYNTH00000000000/20261206/ap-northeast-2/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=fe5f80f77d5fa3beca038a248ff027d0445342fe',
      forbidden: ['AKIASYNTH00000000000', 'fe5f80f77d5fa3beca038a248ff027d0445342fe'],
    },
    {
      name: 'Authorization: OAuth 파라미터 전체',
      input:
        'Authorization: OAuth oauth_consumer_key="synth-ckey", oauth_token="synth-otok", oauth_signature="synth-osig"',
      forbidden: ['synth-ckey', 'synth-otok', 'synth-osig'],
    },
    {
      name: 'Authorization: Token / ApiKey / CustomScheme / 인용 값',
      input: `Authorization: Token ${SYNTH_HEX_TOKEN} | authorization: ApiKey synth_api_999 | AUTHORIZATION: Basic "${SYNTH_BASIC_USER_SECRET}"`,
      forbidden: [SYNTH_HEX_TOKEN, 'synth_api_999', SYNTH_BASIC_USER_SECRET],
    },
    {
      name: '단일행 로그 문맥 경계 보존(괄호·쉼표·후속 메시지)',
      input: `upstream rejected (Authorization: Basic ${SYNTH_BASIC_USER_SECRET}) code=401`,
      forbidden: [SYNTH_BASIC_USER_SECRET],
      preserved: ['upstream rejected (', ') code=401'],
    },
    {
      name: 'Base64 단일 패딩(=) 뒤 공백과 후속 토큰 분리 보존',
      input: `Authorization: Basic ${SYNTH_BASIC_USER_SECRET} status=401 retry=false`,
      forbidden: [SYNTH_BASIC_USER_SECRET],
      preserved: ['status=401', 'retry=false'],
    },
  ];

  for (const tc of cases) {
    const out = redactSensitive(tc.input, [], {});
    assert.ok(out.includes('[REDACTED]'), `[${tc.name}] 마스킹 표식이 포함되어야 한다: ${out}`);
    for (const secret of tc.forbidden) {
      assert.equal(out.includes(secret), false, `[${tc.name}] 민감 문자열 누출 금지(${secret}): ${out}`);
    }
    for (const keep of tc.preserved ?? []) {
      assert.ok(out.includes(keep), `[${tc.name}] 비민감 문맥(${keep})이 유지되어야 한다: ${out}`);
    }
  }
});

test('#360-2: 멀티라인 HTTP 헤더(LF/CRLF)와 빈 Authorization 헤더에서 개행 경계를 넘어 다음 헤더를 침범하지 않는다', () => {
  const lfHeaders = [
    'GET /v1/account HTTP/1.1',
    'Host: api.example.test',
    `Authorization: Basic ${SYNTH_BASIC_USER_SECRET}`,
    `Proxy-Authorization: Digest username="${SYNTH_DIGEST_USER}", nonce="${SYNTH_DIGEST_NONCE}", response="${SYNTH_DIGEST_RESPONSE}"`,
    'X-Request-Id: req-safe-001',
    'Authorization:',
    'X-After-Empty-Auth: keep-me',
    'Authorization: Basic',
    'X-After-Scheme-Only: keep-me-too',
    'Accept: application/json',
  ].join('\n');

  const maskedLf = redactSensitive(lfHeaders, [], {});
  for (const leak of [SYNTH_BASIC_USER_SECRET, SYNTH_DIGEST_USER, SYNTH_DIGEST_NONCE, SYNTH_DIGEST_RESPONSE]) {
    assert.equal(maskedLf.includes(leak), false, `LF 헤더 민감값 누출 금지(${leak}): ${maskedLf}`);
  }
  for (const keep of [
    'GET /v1/account HTTP/1.1',
    'Host: api.example.test',
    'X-Request-Id: req-safe-001',
    'X-After-Empty-Auth: keep-me',
    'X-After-Scheme-Only: keep-me-too',
    'Accept: application/json',
  ]) {
    assert.ok(maskedLf.includes(keep), `LF 비민감 헤더 보존(${keep}): ${maskedLf}`);
  }

  const crlfHeaders = `Host: proxy.example.test\r\nProxy-Authorization:   Basic   ${SYNTH_BASIC_PROXY_SECRET}\r\nX-Trace-Id: trace-99\r\n`;
  const maskedCrlf = redactSensitive(crlfHeaders, [], {});
  assert.equal(maskedCrlf.includes(SYNTH_BASIC_PROXY_SECRET), false);
  assert.equal(
    maskedCrlf,
    'Host: proxy.example.test\r\nProxy-Authorization=[REDACTED]\r\nX-Trace-Id: trace-99\r\n',
  );
});

test('#360-3: 자유 텍스트 내 Basic·Bearer·Digest·OAuth·AWS4·고엔트로피 Token 스킴 패턴이 안전하게 마스킹된다', () => {
  const cases: Array<{ name: string; input: string; forbidden: string[]; expectedContains?: string }> = [
    {
      name: '자유 텍스트 Basic 표준 Base64',
      input: `proxy rejected Basic ${SYNTH_BASIC_USER_SECRET} at gateway`,
      forbidden: [SYNTH_BASIC_USER_SECRET],
      expectedContains: 'Basic [REDACTED] at gateway',
    },
    {
      name: '자유 텍스트 Basic 문장 끝 마침표 보존',
      input: `Failed with Basic ${SYNTH_BASIC_USER_SECRET}.`,
      forbidden: [SYNTH_BASIC_USER_SECRET],
      expectedContains: 'Basic [REDACTED].',
    },
    {
      name: '자유 텍스트 Basic 짧은 4자 Base64(a:b)',
      input: `sent basic   \t  ${SYNTH_BASIC_SHORT}`,
      forbidden: [SYNTH_BASIC_SHORT],
      expectedContains: 'Basic [REDACTED]',
    },
    {
      name: '자유 텍스트 Basic 절단된 Base64 접두',
      input: 'truncated Basic dXNlcjpzZW',
      forbidden: ['dXNlcjpzZW'],
      expectedContains: 'Basic [REDACTED]',
    },
    {
      name: '자유 텍스트 Basic 퍼센트 인코딩 패딩(%3D)',
      input: 'encoded Basic dXNlcjpzZWNyZXQ%3D',
      forbidden: ['dXNlcjpzZWNyZXQ'],
      expectedContains: 'Basic [REDACTED]',
    },
    {
      name: '자유 텍스트 Basic 평문 user:pass',
      input: 'leaked Basic synthuser:synthpass123',
      forbidden: ['synthuser:synthpass123', 'synthpass123'],
      expectedContains: 'Basic [REDACTED]',
    },
    {
      name: '자유 텍스트 Basic 합성 토큰',
      input: 'header Basic tok_basic_12345',
      forbidden: ['tok_basic_12345'],
      expectedContains: 'Basic [REDACTED]',
    },
    {
      name: '자유 텍스트 Bearer 다중 공백·탭',
      input: `retry with bearer  \t  ${SYNTH_BEARER_JWT}`,
      forbidden: [SYNTH_BEARER_JWT],
      expectedContains: 'Bearer [REDACTED]',
    },
    {
      name: '자유 텍스트 Digest 다중 파라미터',
      input: `challenge Digest username="${SYNTH_DIGEST_USER}", realm="api", nonce="${SYNTH_DIGEST_NONCE}", response="${SYNTH_DIGEST_RESPONSE}" end`,
      forbidden: [SYNTH_DIGEST_USER, SYNTH_DIGEST_NONCE, SYNTH_DIGEST_RESPONSE],
      expectedContains: 'Digest [REDACTED] end',
    },
    {
      name: '자유 텍스트 OAuth 파라미터',
      input: 'OAuth oauth_consumer_key="ck-synth", oauth_token="tk-synth", oauth_signature="sg-synth"',
      forbidden: ['ck-synth', 'tk-synth', 'sg-synth'],
      expectedContains: 'OAuth [REDACTED]',
    },
    {
      name: '자유 텍스트 AWS4-HMAC-SHA256',
      input:
        'AWS4-HMAC-SHA256 Credential=AKIASYNTH999/20261206/kr/s3/aws4_request, SignedHeaders=host, Signature=deadbeef123456',
      forbidden: ['AKIASYNTH999', 'deadbeef123456'],
      expectedContains: 'AWS4-HMAC-SHA256 [REDACTED]',
    },
    {
      name: '자유 텍스트 고엔트로피 Token(40자 16진수 / JWT)',
      input: `Token ${SYNTH_HEX_TOKEN} and Token ${SYNTH_BEARER_JWT}`,
      forbidden: [SYNTH_HEX_TOKEN, SYNTH_BEARER_JWT],
      expectedContains: 'Token [REDACTED] and Token [REDACTED]',
    },
    {
      name: '일반 민감 키(auth_token)에 스킴+공백 값이 들어온 경우에도 본문 누출 금지',
      input: `auth_token: Basic ${SYNTH_BASIC_USER_SECRET} / token=Bearer ${SYNTH_BEARER_JWT}`,
      forbidden: [SYNTH_BASIC_USER_SECRET, SYNTH_BEARER_JWT],
    },
  ];

  for (const tc of cases) {
    const out = redactSensitive(tc.input, [], {});
    for (const leak of tc.forbidden) {
      assert.equal(out.includes(leak), false, `[${tc.name}] 민감값 누출 금지(${leak}): ${out}`);
    }
    if (tc.expectedContains) {
      assert.ok(out.includes(tc.expectedContains), `[${tc.name}] 기대 결과(${tc.expectedContains}): ${out}`);
    }
  }
});

test('#360-4: 자유 텍스트의 일반 영어·한국어 문구는 오탐 마스킹하지 않는다', () => {
  const safePhrases = [
    'Basic mode enabled for paper trading',
    'Basic auth is disabled on local workbench',
    'Basic authentication check passed',
    'Basic settings and Basic configuration loaded',
    'Basic AuthHeader validation and Basic authMode flag',
    'Basic read-only strategy with Basic BASIC_MODE and Basic read/write',
    'Basic phase1 check on Basic v2 at Basic 12:34:56 (2026-12-06)',
    'Basic 모드 설정 완료 (Basic (default))',
    'Basic fjord sightseeing log',
    'Digest summary generated for 2026-12-06',
    'Digest report ok and Digest mode ready',
    'Digest summary=ok without auth params',
    'Token count is 42 and Token cache hit rate is 99%',
    'Token expired, starting Token refresh under Token budget',
    'Token 12345 on 2026-12-06 with Token AuthenticationFailed',
    'OAuth flow started and AWS4-HMAC-SHA256 signing verified',
  ];

  for (const phrase of safePhrases) {
    const out = redactSensitive(phrase, [], {});
    assert.equal(out, phrase, `일반 문구 오탐 마스킹 금지: "${phrase}" -> "${out}"`);
  }

  assert.equal(isSensitiveFieldName('Authorization'), true);
  assert.equal(isSensitiveFieldName('Proxy-Authorization'), true);
  assert.equal(isSensitiveFieldName('proxy_authorization'), true);
  assert.equal(isSensitiveFieldName('proxyAuthorization'), true);
  assert.equal(isSensitiveFieldName('requiresAuthorization'), false);
});

test('#360-5: JSON·이스케이프 JSON·구조화 객체·Error.cause 직렬화에서 Authorization/Proxy-Authorization이 완전 마스킹되고 JSON 유효성이 유지된다', () => {
  // 1) 일반 JSON 문자열
  const rawJson = JSON.stringify({
    Authorization: `Basic ${SYNTH_BASIC_USER_SECRET}`,
    'Proxy-Authorization': `Digest username="${SYNTH_DIGEST_USER}", response="${SYNTH_DIGEST_RESPONSE}"`,
    detail: `Upstream Authorization: Basic ${SYNTH_BASIC_PROXY_SECRET} / Digest username="${SYNTH_DIGEST_USER}", response="${SYNTH_DIGEST_RESPONSE}"`,
    note: 'Basic mode with Digest summary and Token count',
  });
  const redactedJson = redactSensitive(rawJson, [], {});
  const parsed = JSON.parse(redactedJson) as Record<string, string>;
  assert.equal(parsed.Authorization, '[REDACTED]');
  assert.equal(parsed['Proxy-Authorization'], '[REDACTED]');
  assert.equal(parsed.detail.includes(SYNTH_BASIC_PROXY_SECRET), false);
  assert.equal(parsed.detail.includes(SYNTH_DIGEST_USER), false);
  assert.equal(parsed.detail.includes(SYNTH_DIGEST_RESPONSE), false);
  assert.equal(parsed.note, 'Basic mode with Digest summary and Token count');

  // 2) 이중 직렬화(이스케이프 JSON) 문자열
  const doubleEncoded = JSON.stringify({
    wrapped: JSON.stringify({
      Authorization: `Basic ${SYNTH_BASIC_USER_SECRET}`,
      'Proxy-Authorization': `Bearer ${SYNTH_BEARER_JWT}`,
    }),
  });
  const redactedDouble = redactSensitive(doubleEncoded, [], {});
  const outer = JSON.parse(redactedDouble) as { wrapped: string };
  const inner = JSON.parse(outer.wrapped) as Record<string, string>;
  assert.equal(inner.Authorization, '[REDACTED]');
  assert.equal(inner['Proxy-Authorization'], '[REDACTED]');

  // 3) redactSensitiveValue: 객체·배열·Error·중첩 cause
  const causeErr = new Error(
    `Proxy-Authorization: Basic ${SYNTH_BASIC_PROXY_SECRET} | Digest username="${SYNTH_DIGEST_USER}", response="${SYNTH_DIGEST_RESPONSE}"`,
  );
  const topErr = new Error(`Authorization: Basic ${SYNTH_BASIC_USER_SECRET}`, {
    cause: {
      'Proxy-Authorization': `Basic ${SYNTH_BASIC_PROXY_SECRET}`,
      proxyAuthorization: `Bearer ${SYNTH_BEARER_JWT}`,
      headers: {
        Authorization: `Digest username="${SYNTH_DIGEST_USER}", response="${SYNTH_DIGEST_RESPONSE}"`,
        'X-Mode': 'Basic mode',
      },
      inner: causeErr,
    },
  });

  const redactedVal = redactSensitiveValue({ err: topErr }, [], {});
  const serialized = JSON.stringify(redactedVal);
  for (const leak of [
    SYNTH_BASIC_USER_SECRET,
    SYNTH_BASIC_PROXY_SECRET,
    SYNTH_BEARER_JWT,
    SYNTH_DIGEST_USER,
    SYNTH_DIGEST_RESPONSE,
  ]) {
    assert.equal(serialized.includes(leak), false, `객체/Error 직렬화 민감값 누출 금지(${leak}): ${serialized}`);
  }
  assert.ok(serialized.includes('Basic mode'), `비민감 필드 값은 유지되어야 한다: ${serialized}`);
});

test('#360-6: 기존 KIS 앱키·시크릿·계좌·HTS·승인키 마스킹 유지 및 절단 경계·다중 패스 멱등성 검증', () => {
  const synthEnv: NodeJS.ProcessEnv = {
    KIS_APP_KEY: 'PS_SYNTH_APP_KEY_001122',
    KIS_APP_SECRET: 'SYNTH_APP_SECRET_998877',
    KIS_CANO: '50123456',
    KIS_ACNT_PRDT_CD: '01',
    KIS_HTS_ID: 'synthHtsUser01',
    KIS_WS_APPROVAL_KEY: 'synth-ws-approval-key-abcdef',
  };

  const kisPayload = [
    `Authorization: Basic ${SYNTH_BASIC_USER_SECRET}`,
    `appKey=${synthEnv.KIS_APP_KEY}`,
    `appSecret=${synthEnv.KIS_APP_SECRET}`,
    `account=${synthEnv.KIS_CANO}-${synthEnv.KIS_ACNT_PRDT_CD}`,
    `combined=${synthEnv.KIS_CANO}${synthEnv.KIS_ACNT_PRDT_CD}`,
    `hts_id=${synthEnv.KIS_HTS_ID}`,
    `approval_key=${synthEnv.KIS_WS_APPROVAL_KEY}`,
    'inlineAcct=50998877-01',
  ].join(' ');

  const masked = redactSensitive(kisPayload, [], synthEnv);
  for (const secret of [
    SYNTH_BASIC_USER_SECRET,
    synthEnv.KIS_APP_KEY!,
    synthEnv.KIS_APP_SECRET!,
    synthEnv.KIS_CANO!,
    synthEnv.KIS_HTS_ID!,
    synthEnv.KIS_WS_APPROVAL_KEY!,
    '50998877',
  ]) {
    assert.equal(masked.includes(secret), false, `기존 KIS 민감값 누출 금지(${secret}): ${masked}`);
  }

  // 다중 패스 멱등성 검증 (`[REDACTED]]` 중복 대괄호 발생 금지)
  const secondPass = redactSensitive(masked, [], synthEnv);
  assert.equal(secondPass, masked, '2차 마스킹 결과가 1차 결과와 완전히 동일해야 한다');
  assert.equal(secondPass.includes('[REDACTED]]'), false, '중복 대괄호가 생기면 안 된다');

  // maxLength 절단 경계에 걸린 Authorization Basic/Digest 조각 비노출 검증
  const boundaryInputs = [
    `${'A'.repeat(25)} Authorization: Basic ${SYNTH_BASIC_USER_SECRET} ${'Z'.repeat(200)}`,
    `${'A'.repeat(16)} Proxy-Authorization: Digest username="${SYNTH_DIGEST_USER}", response="${SYNTH_DIGEST_RESPONSE}" ${'Z'.repeat(200)}`,
    `${'A'.repeat(30)} Basic ${SYNTH_BASIC_USER_SECRET} ${'Z'.repeat(200)}`,
  ];
  for (const raw of boundaryInputs) {
    const cut = redactSensitive(raw, [], {}, 48);
    assert.equal(cut.includes('dXNl'), false, `절단 경계 Basic 접두 누출 금지: ${cut}`);
    assert.equal(cut.includes(SYNTH_DIGEST_USER), false, `절단 경계 Digest 사용자 누출 금지: ${cut}`);
    assert.equal(cut.includes(SYNTH_DIGEST_RESPONSE), false, `절단 경계 Digest 응답 누출 금지: ${cut}`);
    assert.equal(cut.includes('[REDACTED]]'), false, `절단 재마스킹 중복 대괄호 금지: ${cut}`);
  }
});

test('#360-7: 적대적 대용량 입력에서도 ReDoS 역추적 폭증 없이 선형 시간 내에 완료된다', () => {
  const adversarialPayloads = [
    // 다량의 공백·쉼표·미완성 파라미터
    `Authorization: Digest ${'a="1", '.repeat(4_000)}response="${'x'.repeat(20_000)}`,
    // 반복되는 Authorization/Basic 접두와 긴 비일치 꼬리
    `${'Authorization:   \t  Basic   '.repeat(3_000)}${'!'.repeat(20_000)}`,
    // 대량 백슬래시 + 이스케이프 따옴표
    `{"detail": "Authorization: Digest username=\\"${'\\\\a'.repeat(10_000)}`,
    // 대량 등호 패딩
    `Authorization: Basic ${'A'.repeat(10_000)}${'='.repeat(10_000)}, status=401`,
    // 대량 자유 텍스트 Digest/Basic/Token 키워드 반복
    `${'Digest summary Basic mode Token count '.repeat(3_000)}`,
  ];

  const startMs = performance.now();
  for (const payload of adversarialPayloads) {
    const out = redactSensitive(payload, [], {}, 16_384);
    assert.ok(typeof out === 'string' && out.length > 0);
  }
  const elapsedMs = performance.now() - startMs;
  assert.ok(
    elapsedMs < 250,
    `적대적 대용량 입력 5종 정화가 선형 시간(250ms 이내)에 완료되어야 한다(실측: ${elapsedMs.toFixed(1)}ms)`,
  );
});
