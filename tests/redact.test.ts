import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  JsonDepthCursor,
  isSensitiveFieldName,
  redactSensitive,
  redactSensitiveValue,
} from '../server/redact.ts';

// 테스트 전용 합성(더미) 자격증명 상수 — 실제 비밀값 사용 금지
const SYNTH_BASIC_USER_SECRET = 'dXNlcjpzZWNyZXQ='; // "user:secret"
const SYNTH_BASIC_PROXY_SECRET = 'cHJveHk6c2VjcmV0'; // "proxy:secret"
const SYNTH_BASIC_DOUBLE_PAD = 'YWRtaW46cGFzcw=='; // "admin:pass"
const SYNTH_BASIC_SHORT = 'YTpi'; // "a:b"
const SYNTH_BEARER_JWT = [
  Buffer.from('{"alg":"HS256","typ":"JWT"}', 'utf8').toString('base64url'),
  Buffer.from('{"sub":"synth-user"}', 'utf8').toString('base64url'),
  Buffer.from('synth-signature', 'utf8').toString('base64url'),
].join('.');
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
        'Authorization: AWS4-HMAC-SHA256 Credential=SYNTHACCESSKEY000000/20261206/ap-northeast-2/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=fe5f80f77d5fa3beca038a248ff027d0445342fe',
      forbidden: ['SYNTHACCESSKEY000000', 'fe5f80f77d5fa3beca038a248ff027d0445342fe'],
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
        'AWS4-HMAC-SHA256 Credential=SYNTHACCESSKEY999/20261206/kr/s3/aws4_request, SignedHeaders=host, Signature=deadbeef123456',
      forbidden: ['SYNTHACCESSKEY999', 'deadbeef123456'],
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

test('#360-7: 적대적 대용량 입력 및 M2 64KB 비고정 $ 페이로드가 ReDoS 없이 선형 시간 내에 완료된다', () => {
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

  // M2 회귀: 64KB 후행 반복 불일치 페이로드 3종 (이전 Θ(N²) 1431ms → O(N) 수 ms 이내)
  const m2Payloads64k = [
    `Basic ${'.'.repeat(65_529)}x`,
    `Token ${'.'.repeat(65_529)}x`,
    `Basic ${'%3d'.repeat(21_800)}x`,
  ];

  // 워밍업 후 측정해 콜드 JIT 노이즈 배제
  for (const p of [...adversarialPayloads, ...m2Payloads64k]) {
    redactSensitive(p.slice(0, 1_024), [], {}, 1_024);
  }

  const startMs = performance.now();
  for (const payload of adversarialPayloads) {
    const out = redactSensitive(payload, [], {}, 16_384);
    assert.ok(typeof out === 'string' && out.length > 0);
  }
  for (const payload of m2Payloads64k) {
    const out = redactSensitive(payload, [], {}, 70_000);
    assert.equal(out, payload, 'M2 적대적 비자격증명 페이로드는 오탐 없이 선형 통과해야 한다');
  }
  const elapsedMs = performance.now() - startMs;
  assert.ok(
    elapsedMs < 1_500,
    `적대적 대용량 입력 8종 정화가 여유 상한(1500ms) 내에 완료되어야 한다(실측: ${elapsedMs.toFixed(1)}ms)`,
  );

  // 4배 입력 확대 시 선형성 검증(Θ(N²)이면 16배 폭증)
  const smallPayload = `Basic ${'.'.repeat(16_376)}x Token ${'.'.repeat(16_376)}x Basic ${'%3d'.repeat(5_450)}x`;
  const largePayload = `Basic ${'.'.repeat(65_529)}x Token ${'.'.repeat(65_529)}x Basic ${'%3d'.repeat(21_800)}x`;
  const tSmall0 = performance.now();
  redactSensitive(smallPayload, [], {}, 70_000);
  const smallMs = performance.now() - tSmall0;
  const tLarge0 = performance.now();
  redactSensitive(largePayload, [], {}, 260_000);
  const largeMs = performance.now() - tLarge0;
  assert.ok(
    largeMs < Math.max(250, smallMs * 12),
    `4배 입력 확대 시 비선형 폭증(Θ(N²))이 없어야 한다(small=${smallMs.toFixed(2)}ms, large=${largeMs.toFixed(2)}ms)`,
  );
});

test('#360-8 (M1): 이중 직렬화 JSON \\\\\\" 조기 종료·닫힌 외부 JSON 내 미닫힘·절단 경계 단독 \\ 누출 0건 및 JSON 파싱 무결성 검증', () => {
  // 1) 이중 직렬화 내부 따옴표(\\\") 포함 Authorization / Proxy-Authorization / appSecret
  const case1 = JSON.stringify({
    wrapped: JSON.stringify({
      Authorization: `Digest username="${SYNTH_DIGEST_USER}", response="${SYNTH_DIGEST_RESPONSE}"`,
      'Proxy-Authorization': `Basic "${SYNTH_BASIC_USER_SECRET}"`,
      appSecret: 'my"quoted"secret999',
    }),
  });
  const out1 = redactSensitive(case1, [], {});
  const outer1 = JSON.parse(out1) as { wrapped: string };
  const inner1 = JSON.parse(outer1.wrapped) as Record<string, string>;
  assert.equal(inner1.Authorization, '[REDACTED]');
  assert.equal(inner1['Proxy-Authorization'], '[REDACTED]');
  assert.equal(inner1.appSecret, '[REDACTED]');
  for (const leak of [SYNTH_DIGEST_USER, SYNTH_DIGEST_RESPONSE, SYNTH_BASIC_USER_SECRET, 'quoted', 'secret999']) {
    assert.equal(out1.includes(leak), false, `M1-1 누출 금지(${leak}): ${out1}`);
  }

  // 2) 외부 JSON detail 내 이스케이프 따옴표 포함 Digest username="alice\"bob"
  const case2 = JSON.stringify({
    detail: `Authorization: Digest username="alice\\"bob", response="${SYNTH_DIGEST_RESPONSE}"`,
  });
  const out2 = redactSensitive(case2, [], {});
  const parsed2 = JSON.parse(out2) as { detail: string };
  assert.equal(parsed2.detail, 'Authorization=[REDACTED]');
  assert.equal(out2.includes('bob'), false);
  assert.equal(out2.includes(SYNTH_DIGEST_RESPONSE), false);

  // 3) 닫힌 외부 JSON 내부의 미닫힘 따옴표 (Digest, wrapped Negotiate, wrapped appSecret)
  const case3a = JSON.stringify({
    detail: `Authorization: Digest username="alice", response="${SYNTH_DIGEST_RESPONSE}`,
  });
  const out3a = redactSensitive(case3a, [], {});
  const parsed3a = JSON.parse(out3a) as { detail: string };
  assert.equal(parsed3a.detail, 'Authorization=[REDACTED]');
  assert.equal(out3a.includes(SYNTH_DIGEST_RESPONSE), false);

  const case3b = JSON.stringify({
    wrapped: '{"Authorization":"Negotiate YIIsecretToken123456',
  });
  const out3b = redactSensitive(case3b, [], {});
  JSON.parse(out3b);
  assert.equal(out3b.includes('YIIsecretToken123456'), false, `M1-3b 누출 금지: ${out3b}`);

  const case3c = JSON.stringify({
    wrapped: '{"appSecret":"SUPER_SECRET_XYZ_999',
  });
  const out3c = redactSensitive(case3c, [], {});
  JSON.parse(out3c);
  assert.equal(out3c.includes('SUPER_SECRET_XYZ_999'), false, `M1-3c 누출 금지: ${out3c}`);

  // 4) 절단 윈도우(effectiveMax=48, slack=1024 → 1072)가 \" 사이 단독 \에서 끊기는 경우
  const case4 = `Authorization: Digest username=\\"${'S'.repeat(1_038)}\\"${'Z'.repeat(50)}`;
  const out4 = redactSensitive(case4, [], {}, 48);
  assert.equal(out4.includes('SSSS'), false, `M1-4 단독 \\ 절단 경계 누출 금지: ${out4}`);
  assert.ok(out4.startsWith('Authorization=[REDACTED]'), `M1-4 정상 마스킹 기대: ${out4}`);
});

test('#360-9 (M3): BWS·중복 스킴·단일 따옴표 이스케이프·빈 파라미터·세미콜론·RFC tchar(.,+)·단일 따옴표 키·다중 토큰 스킴 검증', () => {
  const cases: Array<{ name: string; input: string; forbidden: string[]; preserved?: string[] }> = [
    {
      name: 'RFC 9110 BWS (2번째 파라미터 공백)',
      input: `Authorization: Digest username="alice", response = "${SYNTH_DIGEST_RESPONSE}"`,
      forbidden: ['alice', SYNTH_DIGEST_RESPONSE],
    },
    {
      name: 'RFC 9110 BWS (첫 파라미터부터 양옆 공백)',
      input: `Authorization: Digest username = "alice", response = "${SYNTH_DIGEST_RESPONSE}"`,
      forbidden: ['alice', SYNTH_DIGEST_RESPONSE],
    },
    {
      name: '중복 스킴 Bearer Bearer',
      input: 'Authorization: Bearer Bearer synth_jwt_secret_value_12345',
      forbidden: ['synth_jwt_secret_value_12345'],
    },
    {
      name: '중복 스킴 Basic Basic',
      input: `Authorization: Basic Basic ${SYNTH_BASIC_USER_SECRET}`,
      forbidden: [SYNTH_BASIC_USER_SECRET],
    },
    {
      name: '중복 스킴 Digest Digest',
      input: `Authorization: Digest Digest username="alice", response="${SYNTH_DIGEST_RESPONSE}"`,
      forbidden: ['alice', SYNTH_DIGEST_RESPONSE],
    },
    {
      name: '단일 따옴표 이스케이프(\\\') 포함 Digest',
      input: `Authorization: Digest username='alice\\'bob', response='${SYNTH_DIGEST_RESPONSE}'`,
      forbidden: ['alice', 'bob', SYNTH_DIGEST_RESPONSE],
    },
    {
      name: '단일 따옴표 이스케이프(\\\') 포함 Negotiate',
      input: `Authorization: Negotiate 'foo\\'barsecret123'`,
      forbidden: ['barsecret123'],
    },
    {
      name: '빈 비인용 파라미터(opaque=,)',
      input: `Authorization: Digest opaque=, response="${SYNTH_DIGEST_RESPONSE}"`,
      forbidden: [SYNTH_DIGEST_RESPONSE],
    },
    {
      name: '세미콜론 구분 Digest 파라미터',
      input: `Authorization: Digest username="alice"; qop=auth; response="${SYNTH_DIGEST_RESPONSE}"`,
      forbidden: ['alice', SYNTH_DIGEST_RESPONSE],
    },
    {
      name: 'RFC 9110 tchar 스킴(., +): OAuth2.0 / JWT+DPoP / DPoP / HOBA / Mutual / Signature',
      input: [
        'Authorization: OAuth2.0 supersecret_oauth20_12345',
        'Authorization: JWT+DPoP supersecret_jwtdpop_12345',
        'Authorization: DPoP supersecret_dpop_12345',
        'Authorization: HOBA supersecret_hoba_12345',
        'Authorization: Mutual version=1, user="synth_mutual", sig="deadbeef99"',
        'Authorization: Signature keyId="synth-kid", algorithm="rsa-sha256", signature="synth_sig_99"',
      ].join('\n'),
      forbidden: [
        'supersecret_oauth20_12345',
        'supersecret_jwtdpop_12345',
        'supersecret_dpop_12345',
        'supersecret_hoba_12345',
        'synth_mutual',
        'deadbeef99',
        'synth-kid',
        'synth_sig_99',
      ],
    },
    {
      name: '단일 따옴표 키(util.inspect 스타일)',
      input: `{ 'Proxy-Authorization': 'Negotiate YIIsecretToken123456', 'Authorization': 'ApiKey secret_api_key_999' }`,
      forbidden: ['YIIsecretToken123456', 'secret_api_key_999'],
    },
    {
      name: '공백 다중 토큰 스킴(ApiKey / HMAC-SHA256) 및 후속 status=401 보존',
      input:
        'Authorization: ApiKey key_id_01 super_secret_99999 status=401 | Authorization: HMAC-SHA256 1700000000 nonce123 deadbeef9876543210 failed',
      forbidden: ['key_id_01', 'super_secret_99999', '1700000000', 'nonce123', 'deadbeef9876543210'],
      preserved: ['status=401', 'failed'],
    },
  ];

  for (const tc of cases) {
    const out = redactSensitive(tc.input, [], {});
    for (const secret of tc.forbidden) {
      assert.equal(out.includes(secret), false, `[${tc.name}] 민감값 누출 금지(${secret}): ${out}`);
    }
    for (const keep of tc.preserved ?? []) {
      assert.ok(out.includes(keep), `[${tc.name}] 문맥 보존(${keep}): ${out}`);
    }
  }
});

test('#360-10 (M4): 자유 텍스트 RFC 5849 OAuth realm·AWS4 역순·후행 콜론·비패딩 Base64·%2B/%2F·인용·단측 콜론 마스킹 검증', () => {
  const cases: Array<{ name: string; input: string; forbidden: string[]; expectedContains?: string }> = [
    {
      name: 'RFC 5849 OAuth realm 선행',
      input:
        'OAuth realm="Example", oauth_consumer_key="ck-synth", oauth_token="tk-synth", oauth_signature="sg-synth"',
      forbidden: ['ck-synth', 'tk-synth', 'sg-synth'],
      expectedContains: 'OAuth [REDACTED]',
    },
    {
      name: 'AWS4-HMAC-SHA256 SignedHeaders 선행 순서',
      input:
        'AWS4-HMAC-SHA256 SignedHeaders=host;x-amz-date, Credential=SYNTHKEY001/20261206/kr/s3/aws4_request, Signature=deadbeef123456',
      forbidden: ['SYNTHKEY001', 'deadbeef123456'],
      expectedContains: 'AWS4-HMAC-SHA256 [REDACTED]',
    },
    {
      name: '로그 메시지 후행 콜론 인접 Basic',
      input: `Rejected Basic ${SYNTH_BASIC_USER_SECRET}: invalid password`,
      forbidden: [SYNTH_BASIC_USER_SECRET],
      expectedContains: 'Rejected Basic [REDACTED]: invalid password',
    },
    {
      name: '6/7/11자 비패딩 Basic Base64 (YTpiYw / YWI6Y2Q / YWJjZGVmOnA / YWFhYWFhOmI)',
      input: 'Basic YTpiYw | Basic YWI6Y2Q | Basic YWJjZGVmOnA | Basic YWFhYWFhOmI',
      forbidden: ['YTpiYw', 'YWI6Y2Q', 'YWJjZGVmOnA', 'YWFhYWFhOmI'],
    },
    {
      name: '퍼센트 인코딩 %2F / %2B / %3D Basic Base64',
      input: 'Basic dXNlcjo%2FPz8%3D and Basic dXNlcjo%2BPj4%3D',
      forbidden: ['dXNlcjo%2FPz8%3D', 'dXNlcjo%2BPj4%3D'],
    },
    {
      name: '자유 텍스트 인용 Basic 및 Bearer',
      input: `Failed with Basic "${SYNTH_BASIC_USER_SECRET}" and Bearer "synth_bearer_secret_123" and Bearer 'synth_single_bearer_456' at proxy`,
      forbidden: [SYNTH_BASIC_USER_SECRET, 'synth_bearer_secret_123', 'synth_single_bearer_456'],
      expectedContains: 'Failed with Basic [REDACTED] and Bearer [REDACTED] and Bearer [REDACTED] at proxy',
    },
    {
      name: 'RFC 7617 단측 콜론(:pass / api_key:)',
      input: 'leaked Basic :synth_secret_pass and Basic synth_api_key: end',
      forbidden: ['synth_secret_pass', 'synth_api_key'],
      expectedContains: 'leaked Basic [REDACTED] and Basic [REDACTED] end',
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

test('#360-11 (m1·m2): 랜덤 대소문자 Token·%3D/내부 =·Bearer obs-fold 및 HTTP 챌린지·Title-Case·호스트/시각·내부 = 비오탐 검증', () => {
  // m1: 대소문자 전용 고엔트로피 Token, %3D 및 내부 = Token, Bearer obs-fold
  const m1TokenLetterOnly = redactSensitive(
    'Token ghp_AbCdEfGhIjKlMnOpQrStUvWxYzAbCdEfGh',
    [],
    {},
  );
  assert.equal(m1TokenLetterOnly, 'Token [REDACTED]');

  const m1TokenSuffix = redactSensitive(
    'Token abcdef1234567890abcd%3D and Token abcdef1234567890abcd=xyz',
    [],
    {},
  );
  assert.equal(m1TokenSuffix, 'Token [REDACTED] and Token [REDACTED]');

  // HTTP obs-fold(\r?\n[ \t]+)는 마스킹하되 개행 첫 열 헤더(Host:)는 침범하지 않음
  const obsFold = redactSensitive('Bearer\r\n  synth_folded_token_123', [], {});
  assert.equal(obsFold, 'Bearer [REDACTED]');
  const nextLineHeader = redactSensitive('Bearer\nHost: api.example.test', [], {});
  assert.equal(nextLineHeader, 'Bearer\nHost: api.example.test');

  // m2: 오탐 차단 (HTTP 챌린지, Title-Case 영단어, 콜론 포함 비자격증명, ISO 시각)
  const m2SafeCases = [
    'WWW-Authenticate: Basic realm="KIS"',
    'Proxy-Authenticate: Basic realm="proxy"',
    'WWW-Authenticate: Basic charset="UTF-8"',
    'Basic Only mode and Basic Onto step',
    'Basic Okta integration and Basic Otis log',
    'Basic Ogle Basic Oils Basic Oily Basic Omnipotent Basic Lissajous Basic Okla Basic Omsk',
    'Basic mode:paper and Basic phase:1',
    'Basic localhost:4303 and Basic 127.0.0.1:4303',
    'Basic 2026-12-06T18:30:00Z',
    'Basic mode: enabled',
    'Basic "mode" and Basic \'default\'',
    'OAuth realm="Example"',
  ];
  for (const safe of m2SafeCases) {
    const out = redactSensitive(safe, [], {});
    assert.equal(out, safe, `m2 오탐 마스킹 금지: "${safe}" -> "${out}"`);
  }

  // m2: 내부 '=' 포함 단일 스킴 토큰 뒤 ', status=401, retry=false' 보존
  const internalEq = redactSensitive(
    'Authorization: Bearer tok=123, status=401, retry=false',
    [],
    {},
  );
  assert.equal(internalEq, 'Authorization=[REDACTED], status=401, retry=false');
});

test('#360-12: 스트레스 입력 전체에서 2패스·3패스 다중 마스킹 멱등성이 100% 보장된다', () => {
  const stressInputs = [
    `Authorization: Basic ${SYNTH_BASIC_USER_SECRET} status=401`,
    `Authorization: Bearer tok=123, status=401, retry=false`,
    `Proxy-Authorization: Digest username = "alice", opaque=, response = "${SYNTH_DIGEST_RESPONSE}"`,
    `Authorization: Bearer Bearer synth_jwt_secret_value_12345`,
    `Authorization: ApiKey key_id_01 super_secret_99999 status=401`,
    `{ 'Proxy-Authorization': 'Negotiate YIIsecretToken123456' }`,
    JSON.stringify({
      wrapped: JSON.stringify({
        Authorization: `Digest username="${SYNTH_DIGEST_USER}", response="${SYNTH_DIGEST_RESPONSE}"`,
        'Proxy-Authorization': `Basic "${SYNTH_BASIC_USER_SECRET}"`,
      }),
    }),
    `OAuth realm="Example", oauth_consumer_key="ck-synth", oauth_token="tk-synth"`,
    `AWS4-HMAC-SHA256 SignedHeaders=host;x-amz-date, Credential=SYNTHKEY001/20261206/kr/s3/aws4_request, Signature=deadbeef123456`,
    `Rejected Basic ${SYNTH_BASIC_USER_SECRET}: invalid password`,
    `WWW-Authenticate: Basic realm="KIS"`,
    `Token ghp_AbCdEfGhIjKlMnOpQrStUvWxYzAbCdEfGh`,
  ];

  for (const raw of stressInputs) {
    const pass1 = redactSensitive(raw, [], {});
    const pass2 = redactSensitive(pass1, [], {});
    const pass3 = redactSensitive(pass2, [], {});
    assert.equal(pass2, pass1, `2패스 멱등성 불일치: ${raw}`);
    assert.equal(pass3, pass2, `3패스 멱등성 불일치: ${raw}`);
    assert.equal(pass3.includes('[REDACTED]]'), false, `중복 대괄호 금지: ${pass3}`);
  }
});

test('#360-13 (R2-M1): 공백 없는 세미콜론(;) 구분 파라미터 1글자 역추적 차단 및 점(.) 포함 SignedHeaders 마스킹 검증', () => {
  const cases: Array<{ name: string; input: string; expected: string; forbidden: string[] }> = [
    {
      name: 'Authorization: Digest 공백 없는 ;response="..."',
      input: `Authorization: Digest qop=auth;response="${SYNTH_DIGEST_RESPONSE}"`,
      expected: 'Authorization=[REDACTED]',
      forbidden: [SYNTH_DIGEST_RESPONSE, 'e="'],
    },
    {
      name: '자유 텍스트 Digest 공백 없는 ;response="..."',
      input: `Digest qop=auth;response="${SYNTH_DIGEST_RESPONSE}"`,
      expected: 'Digest [REDACTED]',
      forbidden: [SYNTH_DIGEST_RESPONSE],
    },
    {
      name: 'Authorization: AWS4 공백 없는 ;Signature=...',
      input:
        'Authorization: AWS4-HMAC-SHA256 SignedHeaders=host;x-amz-date;Signature=fe5f80f77d5fa3beca038a248ff027d0445342fe',
      expected: 'Authorization=[REDACTED]',
      forbidden: ['fe5f80f77d5fa3beca038a248ff027d0445342fe'],
    },
    {
      name: '자유 텍스트 OAuth 공백 없는 ;oauth_token=...;oauth_signature=...',
      input: 'OAuth oauth_version=1.0;oauth_token="tk-synth";oauth_signature="sg-synth"',
      expected: 'OAuth [REDACTED]',
      forbidden: ['tk-synth', 'sg-synth'],
    },
    {
      name: 'AWS4 SignedHeaders 내 점(.) 포함 헤더(x-custom.header)',
      input:
        'Authorization: AWS4-HMAC-SHA256 SignedHeaders=host;x-custom.header;x-amz-date, Credential=SYNTHKEY001/20261206/kr/s3/aws4_request, Signature=deadbeef123456',
      expected: 'Authorization=[REDACTED]',
      forbidden: ['SYNTHKEY001', 'deadbeef123456', '.header'],
    },
  ];

  for (const tc of cases) {
    const out = redactSensitive(tc.input, [], {});
    assert.equal(out, tc.expected, `[${tc.name}] 기대 결과 불일치: ${out}`);
    for (const leak of tc.forbidden) {
      assert.equal(out.includes(leak), false, `[${tc.name}] 민감값 누출 금지(${leak}): ${out}`);
    }
  }
});

test('#360-14 (R2-M2): 다중 토큰 스킴(ApiKey·HMAC-SHA*·SharedKey) snake/kebab/UPPER/인용/Base64 패딩/4토큰 마스킹 및 status=401·failed 보존 검증', () => {
  const cases: Array<{ name: string; input: string; expected: string; forbidden: string[] }> = [
    {
      name: 'ApiKey snake_case 시크릿',
      input: 'Authorization: ApiKey client_alpha sk_live_abcdef_ghijkl',
      expected: 'Authorization=[REDACTED]',
      forbidden: ['client_alpha', 'sk_live_abcdef_ghijkl'],
    },
    {
      name: 'Proxy-Authorization ApiKey snake_case 시크릿',
      input: 'Proxy-Authorization: ApiKey client_alpha sk_live_abcdef_ghijkl',
      expected: 'Proxy-Authorization=[REDACTED]',
      forbidden: ['sk_live_abcdef_ghijkl'],
    },
    {
      name: 'ApiKey kebab-case 시크릿',
      input: 'Authorization: ApiKey my-service super-secret-api-key',
      expected: 'Authorization=[REDACTED]',
      forbidden: ['super-secret-api-key'],
    },
    {
      name: 'ApiKey UPPER_SNAKE_CASE 시크릿',
      input: 'Authorization: ApiKey client1 SUPER_SECRET_PROD_KEY',
      expected: 'Authorization=[REDACTED]',
      forbidden: ['SUPER_SECRET_PROD_KEY'],
    },
    {
      name: 'ApiKey 인용 비밀 토큰',
      input: 'Authorization: ApiKey key_id_01 "super_secret_99999"',
      expected: 'Authorization=[REDACTED]',
      forbidden: ['super_secret_99999'],
    },
    {
      name: 'HMAC-SHA256 Base64 이중 패딩(==) 및 후속 서명 토큰',
      input: 'Authorization: HMAC-SHA256 1700000000 c2lnbmF0dXJlPQ== extra_sig_999',
      expected: 'Authorization=[REDACTED]',
      forbidden: ['c2lnbmF0dXJlPQ', '==', 'extra_sig_999'],
    },
    {
      name: 'HMAC-SHA256 4토큰 구조(appId ts nonce sig)',
      input: 'Authorization: HMAC-SHA256 app_01 1700000000 nonce123 deadbeef9876543210',
      expected: 'Authorization=[REDACTED]',
      forbidden: ['app_01', '1700000000', 'nonce123', 'deadbeef9876543210'],
    },
    {
      name: '후속 status=401·retry=false·failed 문맥 보존',
      input:
        'Authorization: ApiKey client_alpha sk_live_abcdef_ghijkl status=401 retry=false | Authorization: HMAC-SHA256 app_01 1700000000 nonce123 deadbeef9876543210 failed',
      expected: 'Authorization=[REDACTED] status=401 retry=false | Authorization=[REDACTED] failed',
      forbidden: ['sk_live_abcdef_ghijkl', 'deadbeef9876543210'],
    },
  ];

  for (const tc of cases) {
    const out = redactSensitive(tc.input, [], {});
    assert.equal(out, tc.expected, `[${tc.name}] 기대 결과 불일치: ${out}`);
    for (const leak of tc.forbidden) {
      assert.equal(out.includes(leak), false, `[${tc.name}] 민감값 누출 금지(${leak}): ${out}`);
    }
  }
});

test('#360-15 (R2-M3): 닫힌 외부 JSON 내 말미 리터럴 \\(\\\\"}) 짝수 백슬래시(2/4/6개) 및 미닫힘 작은따옴표 JSON.parse 무결성 검증', () => {
  // 1) 말미 리터럴 백슬래시 1개(\\"})·2개(\\\\"}·3개(\\\\\\"}) 모두 누출 0건 + JSON.parse 성공
  for (const backslashes of ['\\', '\\\\', '\\\\\\']) {
    const raw1 = JSON.stringify({ wrapped: `{"appSecret":"SUPER_SECRET_XYZ${backslashes}` });
    const out1 = redactSensitive(raw1, [], {});
    JSON.parse(out1);
    assert.equal(out1.includes('SUPER_SECRET_XYZ'), false, `M3-1(${backslashes.length}) 누출 금지: ${out1}`);

    const raw2 = JSON.stringify({ wrapped: `{"Authorization":"Negotiate YIIsecretToken123456${backslashes}` });
    const out2 = redactSensitive(raw2, [], {});
    JSON.parse(out2);
    assert.equal(out2.includes('YIIsecretToken123456'), false, `M3-2(${backslashes.length}) 누출 금지: ${out2}`);

    const raw3 = JSON.stringify({
      detail: `Authorization: Digest username="alice", response="${SYNTH_DIGEST_RESPONSE}${backslashes}`,
    });
    const out3 = redactSensitive(raw3, [], {});
    const parsed3 = JSON.parse(out3) as { detail: string };
    assert.equal(parsed3.detail, 'Authorization=[REDACTED]');
    assert.equal(out3.includes(SYNTH_DIGEST_RESPONSE), false, `M3-3(${backslashes.length}) 누출 금지: ${out3}`);
  }

  // 2) 미닫힘 작은따옴표(일반 및 말미 리터럴 \\ 포함 + 후속 JSON 필드 공존)에서 JSON.parse 무결성 보장
  const singleQuoteCases = [
    {
      raw: JSON.stringify({ dump: "{ 'Proxy-Authorization': 'Negotiate YIIsecretToken123456" }),
      forbidden: ['YIIsecretToken123456'],
    },
    {
      raw: JSON.stringify({ dump: "{ 'Proxy-Authorization': 'Negotiate YIIsecretToken123456\\" }),
      forbidden: ['YIIsecretToken123456'],
    },
    {
      raw: JSON.stringify({
        dump: "{ 'Proxy-Authorization': 'Negotiate YIIsecretToken123456",
        other: "it's ok",
      }),
      forbidden: ['YIIsecretToken123456'],
      preserved: "it's ok",
    },
    {
      raw: JSON.stringify({ detail: "Authorization: Negotiate 'YIIsecretToken123456" }),
      forbidden: ['YIIsecretToken123456'],
    },
    {
      raw: JSON.stringify({ detail: "Authorization: Negotiate 'YIIsecretToken123456\\" }),
      forbidden: ['YIIsecretToken123456'],
    },
    {
      raw: JSON.stringify({
        detail: `Authorization: Digest username='alice', response='${SYNTH_DIGEST_RESPONSE}`,
      }),
      forbidden: [SYNTH_DIGEST_RESPONSE],
    },
  ];

  for (const tc of singleQuoteCases) {
    const out = redactSensitive(tc.raw, [], {});
    const parsed = JSON.parse(out) as Record<string, string>;
    for (const leak of tc.forbidden) {
      assert.equal(out.includes(leak), false, `M3-single 누출 금지(${leak}): ${out}`);
    }
    if (tc.preserved) {
      assert.equal(parsed.other, tc.preserved, `후속 JSON 필드가 보존되어야 한다: ${out}`);
    }
  }
});

test('#360-16 (R2-M4·R2-m1·R2-n1): JSON 이스케이프 \\r\\n/\\n/\\t 경계·리터럴 \\\\nBearer 비오탐·자유 텍스트 중복 스킴·말미 opaque= 검증', () => {
  // R2-M4: JSON.stringify 멀티라인 문자열 내 \r\n, \n, \t 직후 헤더·자유 텍스트 스킴 전수 마스킹 + 후속 줄 보존 + JSON.parse 무결성
  const jsonEscapedCases: Array<{
    name: string;
    obj: Record<string, string>;
    field: string;
    forbidden: string[];
    preserved: string[];
  }> = [
    {
      name: 'JSON \\r\\n 직후 Authorization: Negotiate 및 후속 X-Next 보존',
      obj: { headers: 'Host: api.example.test\r\nAuthorization: Negotiate YIIsecretToken123456\r\nX-Next: ok' },
      field: 'headers',
      forbidden: ['YIIsecretToken123456'],
      preserved: ['Host: api.example.test', 'X-Next: ok'],
    },
    {
      name: 'JSON \\r\\n 직후 Authorization: Basic 및 후속 X-Next 보존',
      obj: { headers: `Host: a\r\nAuthorization: Basic ${SYNTH_BASIC_USER_SECRET}\r\nX-Next: ok` },
      field: 'headers',
      forbidden: [SYNTH_BASIC_USER_SECRET],
      preserved: ['Host: a', 'X-Next: ok'],
    },
    {
      name: 'JSON \\t 직후 Authorization: DPoP',
      obj: { headers: 'Host: a\tAuthorization: DPoP supersecret_dpop_12345' },
      field: 'headers',
      forbidden: ['supersecret_dpop_12345'],
      preserved: ['Host: a'],
    },
    {
      name: 'JSON \\n 직후 자유 텍스트 Bearer 및 next-line 보존',
      obj: { detail: `Error\nBearer ${SYNTH_BEARER_JWT}\nnext-line` },
      field: 'detail',
      forbidden: [SYNTH_BEARER_JWT],
      preserved: ['Error', 'next-line'],
    },
    {
      name: 'JSON \\n 직후 자유 텍스트 Basic/Digest/OAuth/AWS4/Token 5종',
      obj: {
        detail: [
          'Error 401',
          `Basic ${SYNTH_BASIC_USER_SECRET}`,
          `Digest username="alice", response="${SYNTH_DIGEST_RESPONSE}"`,
          'OAuth oauth_consumer_key="ck-synth", oauth_token="tk-synth"',
          'AWS4-HMAC-SHA256 Credential=SYNTHKEY001/20261206/kr/s3/aws4_request, Signature=deadbeef123456',
          'Token ghp_AbCdEfGhIjKlMnOpQrStUvWxYzAbCdEfGh',
          'next-line',
        ].join('\n'),
      },
      field: 'detail',
      forbidden: [
        SYNTH_BASIC_USER_SECRET,
        SYNTH_DIGEST_RESPONSE,
        'ck-synth',
        'tk-synth',
        'SYNTHKEY001',
        'deadbeef123456',
        'ghp_AbCdEfGhIjKlMnOpQrStUvWxYzAbCdEfGh',
      ],
      preserved: ['Error 401', 'next-line'],
    },
  ];

  for (const tc of jsonEscapedCases) {
    const out = redactSensitive(JSON.stringify(tc.obj), [], {});
    const parsed = JSON.parse(out) as Record<string, string>;
    const val = parsed[tc.field]!;
    for (const leak of tc.forbidden) {
      assert.equal(out.includes(leak), false, `[${tc.name}] 원문 JSON 누출 금지(${leak}): ${out}`);
      assert.equal(val.includes(leak), false, `[${tc.name}] 파싱 값 누출 금지(${leak}): ${val}`);
    }
    for (const keep of tc.preserved) {
      assert.ok(val.includes(keep), `[${tc.name}] 비민감 문맥(${keep}) 보존 필요: ${val}`);
    }
  }

  // 리터럴 \\nBearer (짝수 백슬래시 = 문자 \ + nBearer)는 비오탐 유지
  const literalBackslashN = 'path\\\\nBearer literal_not_scheme';
  assert.equal(redactSensitive(literalBackslashN, [], {}), literalBackslashN);

  // R2-m1: 자유 텍스트 및 일반 민감 키 내 중복 스킴(Bearer Bearer, Basic Basic, Token Token)
  const dupCases: Array<{ name: string; input: string; forbidden: string[]; expected?: string }> = [
    {
      name: '자유 텍스트 Bearer Bearer JWT',
      input: `Error: Bearer Bearer ${SYNTH_BEARER_JWT}`,
      forbidden: [SYNTH_BEARER_JWT],
      expected: 'Error: Bearer [REDACTED]',
    },
    {
      name: 'auth_token: Bearer Bearer JWT',
      input: `auth_token: Bearer Bearer ${SYNTH_BEARER_JWT}`,
      forbidden: [SYNTH_BEARER_JWT],
    },
    {
      name: '자유 텍스트 Basic Basic Base64',
      input: `Error: Basic Basic ${SYNTH_BASIC_USER_SECRET}`,
      forbidden: [SYNTH_BASIC_USER_SECRET],
      expected: 'Error: Basic [REDACTED]',
    },
    {
      name: '자유 텍스트 Token Token 고엔트로피',
      input: 'Error: Token Token ghp_AbCdEfGhIjKlMnOpQrStUvWxYzAbCdEfGh',
      forbidden: ['ghp_AbCdEfGhIjKlMnOpQrStUvWxYzAbCdEfGh'],
      expected: 'Error: Token [REDACTED]',
    },
  ];
  for (const tc of dupCases) {
    const out = redactSensitive(tc.input, [], {});
    for (const leak of tc.forbidden) {
      assert.equal(out.includes(leak), false, `[${tc.name}] 누출 금지(${leak}): ${out}`);
    }
    if (tc.expected) {
      assert.equal(out, tc.expected, `[${tc.name}] 기대 결과 불일치: ${out}`);
    }
  }
  assert.equal(redactSensitive('Basic Basic mode', [], {}), 'Basic Basic mode');
  assert.equal(redactSensitive('Token Token count', [], {}), 'Token Token count');

  // R2-n1: 라인/입력/JSON 말미 빈 비인용 파라미터(opaque=) 꼬리 제거 + 외부 JSON 무결성
  assert.equal(
    redactSensitive(`Authorization: Digest username="alice", response="${SYNTH_DIGEST_RESPONSE}", opaque=`, [], {}),
    'Authorization=[REDACTED]',
  );
  const jsonTrailingOpaque = redactSensitive(
    JSON.stringify({
      detail: `Authorization: Digest username="alice", response="${SYNTH_DIGEST_RESPONSE}", opaque=`,
    }),
    [],
    {},
  );
  assert.equal((JSON.parse(jsonTrailingOpaque) as { detail: string }).detail, 'Authorization=[REDACTED]');
});

test('#360-17 (R2 ReDoS·멱등성): 64KB 백슬래시·세미콜론 적대 입력 선형 시간 및 R2 케이스 2·3패스 멱등성 검증', () => {
  const backslash64k = `${'\\'.repeat(65_500)}nBearer tok_synth_12345`;
  const semicolon64k = `Authorization: Digest qop=auth;${'a'.repeat(65_000)}=1`;
  const escapedBs64k = `{"wrapped":"{\\"appSecret\\":\\"${'\\'.repeat(32_000)}"}`;

  // 워밍업
  redactSensitive(backslash64k.slice(0, 1_024), [], {}, 1_024);
  redactSensitive(semicolon64k.slice(0, 1_024), [], {}, 1_024);

  const t0 = performance.now();
  const outBs = redactSensitive(backslash64k, [], {}, 70_000);
  const outSc = redactSensitive(semicolon64k, [], {}, 70_000);
  const outEsc = redactSensitive(escapedBs64k, [], {}, 70_000);
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs < 1_500, `64KB 백슬래시·세미콜론 적대 입력 3종이 선형 시간 내에 완료되어야 한다(${elapsedMs.toFixed(1)}ms)`);
  assert.equal(outBs.includes('tok_synth_12345'), true, '짝수(65500) 백슬래시 뒤 nBearer는 리터럴로 비오탐이어야 한다');
  assert.equal(outSc, 'Authorization=[REDACTED]');
  JSON.parse(outEsc);

  // R2 추가 케이스 2·3패스 멱등성 검증
  const r2Stress = [
    `Authorization: Digest qop=auth;response="${SYNTH_DIGEST_RESPONSE}"`,
    'Authorization: ApiKey client_alpha sk_live_abcdef_ghijkl status=401',
    'Authorization: HMAC-SHA256 app_01 1700000000 nonce123 deadbeef9876543210 failed',
    JSON.stringify({ wrapped: '{"appSecret":"SUPER_SECRET_XYZ\\' }),
    JSON.stringify({ dump: "{ 'Proxy-Authorization': 'Negotiate YIIsecretToken123456" }),
    JSON.stringify({ headers: `Host: a\r\nAuthorization: Basic ${SYNTH_BASIC_USER_SECRET}\r\nX-Next: ok` }),
    `Error: Bearer Bearer ${SYNTH_BEARER_JWT}`,
    `Authorization: Digest username="alice", response="${SYNTH_DIGEST_RESPONSE}", opaque=`,
  ];
  for (const raw of r2Stress) {
    const p1 = redactSensitive(raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    const p3 = redactSensitive(p2, [], {});
    assert.equal(p2, p1, `R2 2패스 멱등성 불일치: ${raw}`);
    assert.equal(p3, p2, `R2 3패스 멱등성 불일치: ${raw}`);
  }
});

test('#360-18 (R3-M1): 닫힌 작은따옴표 내 균형 "..."·이스케이프·홀수 " 시크릿(util.inspect) 전수 마스킹 및 외부 JSON "other":"it\'s ok" 보존 검증', () => {
  const cases: Array<{ name: string; input: string; expected: string; forbidden: string[] }> = [
    {
      name: 'util.inspect Authorization Digest 내부 큰따옴표+쉼표',
      input: `{ 'Authorization': 'Digest username="alice", response="${SYNTH_DIGEST_RESPONSE}"' }`,
      expected: `{ 'Authorization':'[REDACTED]' }`,
      forbidden: ['alice', SYNTH_DIGEST_RESPONSE],
    },
    {
      name: 'util.inspect Proxy-Authorization OAuth 내부 큰따옴표 3쌍',
      input: `{ 'Proxy-Authorization': 'OAuth oauth_consumer_key="ck-synth", oauth_token="tk-synth", oauth_signature="sg-synth"' }`,
      expected: `{ 'Proxy-Authorization':'[REDACTED]' }`,
      forbidden: ['ck-synth', 'tk-synth', 'sg-synth'],
    },
    {
      name: 'util.inspect 중첩 JSON appSecret (내부 "val"})',
      input: `{ 'appSecret': '{"nested":"SUPER_SECRET_VAL"}' }`,
      expected: `{ 'appSecret':'[REDACTED]' }`,
      forbidden: ['SUPER_SECRET_VAL'],
    },
    {
      name: '작은따옴표 내부 이스케이프(\\"·\\\\) 및 홀수 미닫힘 큰따옴표',
      input: `{ 'appSecret': 'my"secret', 'apiKey': '{"k":"a\\"b\\\\c"}' }`,
      expected: `{ 'appSecret':'[REDACTED]', 'apiKey':'[REDACTED]' }`,
      forbidden: ['my"secret', 'secret', 'a\\"b'],
    },
  ];

  for (const tc of cases) {
    const out = redactSensitive(tc.input, [], {});
    assert.equal(out, tc.expected, `[${tc.name}] 기대 결과 불일치: ${out}`);
    for (const leak of tc.forbidden) {
      assert.equal(out.includes(leak), false, `[${tc.name}] 누출 금지(${leak}): ${out}`);
    }
  }

  // 기존 #360-15 외부 JSON 내 미닫힘 작은따옴표 + 후속 "other":"it's ok" 보존 재확인
  const unclosedWithSibling = JSON.stringify({
    dump: "{ 'Proxy-Authorization': 'Negotiate YIIsecretToken123456",
    other: "it's ok",
  });
  const redactedSibling = redactSensitive(unclosedWithSibling, [], {});
  const parsedSibling = JSON.parse(redactedSibling) as { dump: string; other: string };
  assert.equal(redactedSibling.includes('YIIsecretToken123456'), false);
  assert.equal(parsedSibling.other, "it's ok");
});

test('#360-19 (R3-M2·R3-n1): JSON/인용 닫는 경계 단일 = Base64 서명, extraTail 말미 \\\\, HMAC-SHA384·SharedKeyLite 다중 토큰 검증', () => {
  // 1) JSON 닫는 경계 직전 단일 '=' Base64 서명(HMAC-SHA256 / ApiKey)
  const jsonHmac = JSON.stringify({
    headers: `Authorization: HMAC-SHA256 1700000000 ${SYNTH_BASIC_USER_SECRET}`,
  });
  const outJsonHmac = redactSensitive(jsonHmac, [], {});
  assert.equal((JSON.parse(outJsonHmac) as { headers: string }).headers, 'Authorization=[REDACTED]');
  assert.equal(outJsonHmac.includes(SYNTH_BASIC_USER_SECRET), false);

  const singleQuotedDetail = `{ 'detail': 'Authorization: HMAC-SHA256 1700000000 ${SYNTH_BASIC_USER_SECRET}' }`;
  const outSingleDetail = redactSensitive(singleQuotedDetail, [], {});
  assert.equal(outSingleDetail, `{ 'detail': 'Authorization=[REDACTED]' }`);

  const jsonApiKeyEq = JSON.stringify({
    headers: `Authorization: ApiKey key_id_01 ${SYNTH_BASIC_USER_SECRET}`,
  });
  const outJsonApiKeyEq = redactSensitive(jsonApiKeyEq, [], {});
  assert.equal((JSON.parse(outJsonApiKeyEq) as { headers: string }).headers, 'Authorization=[REDACTED]');

  // 2) 닫힌 외부 JSON 내 extraTail 미닫힘 \"...\\ 인용 시크릿
  const jsonExtraBackslash = JSON.stringify({
    headers: 'Authorization: ApiKey key_id_01 "super_secret_99999\\',
  });
  const outExtraBs = redactSensitive(jsonExtraBackslash, [], {});
  assert.equal((JSON.parse(outExtraBs) as { headers: string }).headers, 'Authorization=[REDACTED]');
  assert.equal(outExtraBs.includes('super_secret_99999'), false);

  // 3) 여는 인용 key="val" 및 status=401 문맥 보존
  const preserveCtx = redactSensitive(
    'Authorization: ApiKey key_id_01 super_secret_99999 reason="bad" status=401',
    [],
    {},
  );
  assert.equal(preserveCtx, 'Authorization=[REDACTED] reason="bad" status=401');

  // 4) R3-n1: HMAC-SHA384 · SharedKeyLite 다중 토큰 스킴
  const sha384Out = redactSensitive(
    'Authorization: HMAC-SHA384 app_01 1700000000 nonce123 deadbeef9876543210 status=401',
    [],
    {},
  );
  assert.equal(sha384Out, 'Authorization=[REDACTED] status=401');

  const sharedLiteOut = redactSensitive(
    `Authorization: SharedKeyLite acct_prod ${SYNTH_BASIC_USER_SECRET} failed`,
    [],
    {},
  );
  assert.equal(sharedLiteOut, 'Authorization=[REDACTED] failed');
});

test('#360-20 (R3-M3·R3-M4): 비래핑/절단 경계 2·3개 백슬래시, 이중 직렬화 opaque=, PLAIN_KV JSON 무결성·\\r\\n/\\n/\\\\"} 경계 검증', () => {
  // R3-M3-1: 비래핑 말미 2·3개 백슬래시 누출 0건
  for (const tail of ['\\\\', '\\\\\\']) {
    const rawKv = `{\\"appSecret\\":\\"SUPER_SECRET_XYZ${tail}`;
    const outKv = redactSensitive(rawKv, [], {});
    assert.equal(outKv.includes('SUPER_SECRET_XYZ'), false, `비래핑 KV(${tail.length}) 누출 금지: ${outKv}`);

    const rawDigest = `Authorization: Digest username=\\"alice\\", response=\\"${SYNTH_DIGEST_RESPONSE}${tail}`;
    const outDigest = redactSensitive(rawDigest, [], {});
    assert.equal(outDigest.includes(SYNTH_DIGEST_RESPONSE), false, `비래핑 Digest(${tail.length}) 누출 금지: ${outDigest}`);
  }

  // R3-M3-2: maxLength=48 절단 경계 1036 'S' + \\\"secretTail\" 누출 0건
  const cutPayload = `Authorization: Digest username=\\"${'S'.repeat(1_036)}\\\\\\"secretTail\\"${'Z'.repeat(50)}`;
  const cutOut = redactSensitive(cutPayload, [], {}, 48);
  assert.equal(cutOut.includes('SSSS'), false, `절단 경계 2·3개 백슬래시 누출 금지: ${cutOut}`);
  assert.equal(cutOut.includes('secretTail'), false, `절단 경계 secretTail 누출 금지: ${cutOut}`);

  // R3-M3-3: 이중 직렬화 JSON 내 말미 opaque=(nextField 유/무 모두) 및 \r\n 앞 opaque=
  const doubleOpaqueWithNext = JSON.stringify({
    wrapped: JSON.stringify({
      detail: `Authorization: Digest qop=auth, response=${SYNTH_DIGEST_RESPONSE}, opaque=`,
      nextField: 'keep-me',
    }),
  });
  const outDoubleNext = redactSensitive(doubleOpaqueWithNext, [], {});
  const innerNext = JSON.parse((JSON.parse(outDoubleNext) as { wrapped: string }).wrapped) as Record<string, string>;
  assert.equal(innerNext.detail, 'Authorization=[REDACTED]');
  assert.equal(innerNext.nextField, 'keep-me');

  const doubleOpaqueOnly = JSON.stringify({
    wrapped: JSON.stringify({
      detail: `Authorization: Digest qop=auth, response=${SYNTH_DIGEST_RESPONSE}, opaque=`,
    }),
  });
  const outDoubleOnly = redactSensitive(doubleOpaqueOnly, [], {});
  const innerOnly = JSON.parse((JSON.parse(outDoubleOnly) as { wrapped: string }).wrapped) as Record<string, string>;
  assert.equal(innerOnly.detail, 'Authorization=[REDACTED]');

  const jsonCrLfOpaque = JSON.stringify({
    detail: `Authorization: Digest qop=auth, response=${SYNTH_DIGEST_RESPONSE}, opaque=\r\nX-Next: ok`,
  });
  const outCrLfOpaque = redactSensitive(jsonCrLfOpaque, [], {});
  assert.equal((JSON.parse(outCrLfOpaque) as { detail: string }).detail, 'Authorization=[REDACTED]\r\nX-Next: ok');

  // R3-M4: replacePlainSensitiveKvLinear JSON.stringify 5종(미닫힘 인용·내부 따옴표·빈 헤더·\n 다음 줄·말미 \\"})
  const plainKvCases: Array<{
    name: string;
    obj: Record<string, string>;
    field: string;
    forbidden: string[];
    preserved: string[];
  }> = [
    {
      name: 'JSON 내 미닫힘 api_key="SUPER_SECRET_XYZ',
      obj: { detail: 'api_key="SUPER_SECRET_XYZ' },
      field: 'detail',
      forbidden: ['SUPER_SECRET_XYZ'],
      preserved: ['api_key=[REDACTED]'],
    },
    {
      name: 'JSON 내 내부 따옴표 포함 api_key=foo"bar_secret',
      obj: { detail: 'api_key=foo"bar_secret' },
      field: 'detail',
      forbidden: ['bar_secret', 'foo'],
      preserved: ['api_key=[REDACTED]'],
    },
    {
      name: 'JSON 내 빈 Authorization 헤더 뒤 \\r\\nX-Next: ok 보존',
      obj: { headers: 'Host: a\r\nAuthorization:\r\nX-Next: ok' },
      field: 'headers',
      forbidden: [],
      preserved: ['Host: a', 'X-Next: ok'],
    },
    {
      name: 'JSON 내 line1\\napi_key: sk_live_123\\nnext-line 보존',
      obj: { detail: 'line1\napi_key: sk_live_123\nnext-line' },
      field: 'detail',
      forbidden: ['sk_live_123'],
      preserved: ['line1', 'api_key=[REDACTED]', 'next-line'],
    },
    {
      name: 'JSON 내 PLAIN_KV 비인용 토큰 말미 리터럴 \\(\\\\"}) 무결성',
      obj: { detail: 'api_key=SUPER_SECRET_TAIL\\' },
      field: 'detail',
      forbidden: ['SUPER_SECRET_TAIL'],
      preserved: ['api_key=[REDACTED]'],
    },
  ];

  for (const tc of plainKvCases) {
    const out = redactSensitive(JSON.stringify(tc.obj), [], {});
    const parsed = JSON.parse(out) as Record<string, string>;
    const val = parsed[tc.field]!;
    for (const leak of tc.forbidden) {
      assert.equal(out.includes(leak), false, `[${tc.name}] 누출 금지(${leak}): ${out}`);
    }
    for (const keep of tc.preserved) {
      assert.ok(val.includes(keep), `[${tc.name}] 문맥 보존(${keep}): ${val}`);
    }
  }
});

test('#360-21 (R3-m1·ReDoS·멱등성): 연속 구분자(;;/,;) 마스킹, 64KB 중첩 따옴표/;;;; 토처 선형성 및 R3 2·3패스 멱등성 검증', () => {
  // R3-m1: 연속 구분자(;; / ,;)
  const consecCases = [
    {
      input: `Authorization: Digest qop=auth;;response="${SYNTH_DIGEST_RESPONSE}"`,
      expected: 'Authorization=[REDACTED]',
    },
    {
      input: `Authorization: Digest qop=auth,; response="${SYNTH_DIGEST_RESPONSE}"`,
      expected: 'Authorization=[REDACTED]',
    },
    {
      input:
        'Authorization: AWS4-HMAC-SHA256 SignedHeaders=host;x-amz-date;;Signature=fe5f80f77d5fa3beca038a248ff027d0445342fe',
      expected: 'Authorization=[REDACTED]',
    },
    {
      input: 'OAuth oauth_version=1.0;;oauth_token="tk-synth",;oauth_signature="sg-synth"',
      expected: 'OAuth [REDACTED]',
    },
  ];
  for (const tc of consecCases) {
    assert.equal(redactSensitive(tc.input, [], {}), tc.expected);
  }

  // 64KB 토처 페이로드 4종(중첩/미닫힘 큰따옴표 in 작은따옴표 + 64KB ;;;; 연속 구분자)
  const torture64k = [
    `{ 'Authorization': '${'"a'.repeat(32_000)}`,
    `{ 'Authorization': '${'"'.repeat(65_000)}`,
    `{ 'Authorization': '"${'a'.repeat(65_000)}`,
    `Authorization: Digest qop=auth${';'.repeat(65_000)}response="deadbeef"`,
  ];
  for (const p of torture64k) {
    redactSensitive(p.slice(0, 1_024), [], {}, 1_024);
  }
  const t0 = performance.now();
  for (const p of torture64k) {
    const out = redactSensitive(p, [], {}, 70_000);
    assert.ok(out.length > 0);
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(
    elapsedMs < 1_500,
    `64KB 중첩 따옴표·연속 구분자 토처 4종이 선형 시간 내에 완료되어야 한다(${elapsedMs.toFixed(1)}ms)`,
  );

  // R3 추가 케이스 2·3패스 멱등성 검증
  const r3Stress = [
    `{ 'Authorization': 'Digest username="alice", response="${SYNTH_DIGEST_RESPONSE}"' }`,
    `{ 'appSecret': '{"nested":"SUPER_SECRET_VAL"}' }`,
    `{ 'appSecret': 'my"secret' }`,
    JSON.stringify({ headers: `Authorization: HMAC-SHA256 1700000000 ${SYNTH_BASIC_USER_SECRET}` }),
    JSON.stringify({ headers: 'Authorization: ApiKey key_id_01 "super_secret_99999\\' }),
    JSON.stringify({
      wrapped: JSON.stringify({
        detail: `Authorization: Digest qop=auth, response=${SYNTH_DIGEST_RESPONSE}, opaque=`,
        nextField: 'keep-me',
      }),
    }),
    JSON.stringify({ detail: 'api_key=SUPER_SECRET_TAIL\\' }),
    `Authorization: Digest qop=auth;;response="${SYNTH_DIGEST_RESPONSE}"`,
  ];
  for (const raw of r3Stress) {
    const p1 = redactSensitive(raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    const p3 = redactSensitive(p2, [], {});
    assert.equal(p2, p1, `R3 2패스 멱등성 불일치: ${raw}`);
    assert.equal(p3, p2, `R3 3패스 멱등성 불일치: ${raw}`);
  }
});

test('#360-22 (C-M1): JSON 문자열 내 이스케이프 탭(\\t) 구분 Authorization·Proxy-Authorization 및 자유 텍스트 전 스킴 마스킹·JSON 무결성 검증', () => {
  const tabJsonCases: Array<{
    name: string;
    obj: Record<string, string>;
    field: string;
    forbidden: string[];
    preserved?: string[];
  }> = [
    {
      name: 'JSON detail 내 Authorization: Negotiate\\tExampleFixture123',
      obj: { detail: 'Authorization: Negotiate\tExampleFixture123' },
      field: 'detail',
      forbidden: ['ExampleFixture123'],
    },
    {
      name: 'JSON headers 내 \\r\\n + Authorization: Basic\\t<b64> + 후속 X-Next',
      obj: { headers: `Host: a\r\nAuthorization: Basic\t${SYNTH_BASIC_USER_SECRET}\r\nX-Next: ok` },
      field: 'headers',
      forbidden: [SYNTH_BASIC_USER_SECRET],
      preserved: ['Host: a', 'X-Next: ok'],
    },
    {
      name: 'JSON Authorization 키 값 Negotiate\\tExampleFixture123',
      obj: { Authorization: 'Negotiate\tExampleFixture123' },
      field: 'Authorization',
      forbidden: ['ExampleFixture123'],
    },
    {
      name: 'JSON Proxy-Authorization\\t:\\tBasic\\t<b64>',
      obj: { detail: `Proxy-Authorization:\tBasic\t${SYNTH_BASIC_PROXY_SECRET}` },
      field: 'detail',
      forbidden: [SYNTH_BASIC_PROXY_SECRET],
    },
    {
      name: 'JSON detail 내 Authorization: Digest/ApiKey/HMAC-SHA256 \\t 구분',
      obj: {
        detail: [
          `Authorization: Digest\tusername="alice",\tresponse="${SYNTH_DIGEST_RESPONSE}"`,
          'Authorization: ApiKey\tkey_id_01\tsuper_secret_99999',
          'Authorization: HMAC-SHA256\t1700000000\tnonce123\tdeadbeef9876543210',
        ].join('\n'),
      },
      field: 'detail',
      forbidden: [SYNTH_DIGEST_RESPONSE, 'super_secret_99999', 'deadbeef9876543210'],
    },
    {
      name: 'JSON detail 내 자유 텍스트 6종 스킴 \\t 구분',
      obj: {
        detail: [
          `Bearer\t${SYNTH_BEARER_JWT}`,
          `Basic\t${SYNTH_BASIC_USER_SECRET}`,
          `Digest\tusername="alice",\tresponse="${SYNTH_DIGEST_RESPONSE}"`,
          'OAuth\toauth_consumer_key="ck-synth",\toauth_token="tk-synth"',
          'AWS4-HMAC-SHA256\tCredential=SYNTHKEY001/20261206/kr/s3/aws4_request,\tSignature=deadbeef123456',
          'Token\tghp_AbCdEfGhIjKlMnOpQrStUvWxYzAbCdEfGh',
          'Basic\tmode',
        ].join('\n'),
      },
      field: 'detail',
      forbidden: [
        SYNTH_BEARER_JWT,
        SYNTH_BASIC_USER_SECRET,
        SYNTH_DIGEST_RESPONSE,
        'ck-synth',
        'tk-synth',
        'SYNTHKEY001',
        'deadbeef123456',
        'ghp_AbCdEfGhIjKlMnOpQrStUvWxYzAbCdEfGh',
      ],
      preserved: ['Basic\tmode'],
    },
  ];

  for (const tc of tabJsonCases) {
    const out = redactSensitive(JSON.stringify(tc.obj), [], {});
    const parsed = JSON.parse(out) as Record<string, string>;
    const val = parsed[tc.field]!;
    for (const leak of tc.forbidden) {
      assert.equal(out.includes(leak), false, `[${tc.name}] JSON 누출 금지(${leak}): ${out}`);
      assert.equal(val.includes(leak), false, `[${tc.name}] 파싱 값 누출 금지(${leak}): ${val}`);
    }
    for (const keep of tc.preserved ?? []) {
      assert.ok(val.includes(keep), `[${tc.name}] 문맥 보존(${keep}): ${val}`);
    }
  }
});

test('#360-23 (C-M2): 말미 공백/빈 값 Authorization 헤더·스킴이 JSON·배열·이중 직렬화·작은따옴표 닫는 경계를 침범하지 않는다', () => {
  const trailingSpaceJsonObjects: Array<Record<string, unknown>> = [
    { detail: 'Authorization: Basic ', status: 401 },
    { detail: 'Authorization: Basic ' },
    { detail: 'Authorization: Basic\t', status: 401 },
    { detail: 'Authorization: Bearer ', status: 401 },
    { detail: 'Authorization: Digest ', status: 401 },
    { detail: 'Authorization: Negotiate ', status: 401 },
    { detail: 'Authorization: ApiKey ', status: 401 },
    { detail: 'Authorization: HMAC-SHA256 ', status: 401 },
    { detail: 'Authorization: ', status: 401 },
    { detail: 'Bearer ', status: 401 },
    { detail: 'Basic ', status: 401 },
    { 'Authorization: Basic ': 1 },
  ];

  for (const obj of trailingSpaceJsonObjects) {
    const raw = JSON.stringify(obj);
    const out = redactSensitive(raw, [], {});
    const parsed = JSON.parse(out) as Record<string, unknown>;
    if ('status' in obj) {
      assert.equal(parsed.status, 401, `후속 status 필드가 손상되면 안 된다: ${out}`);
    }
  }

  // JSON 배열 경계
  for (const arr of [['Authorization: Basic ', 'ok'], ['Authorization: Basic ']]) {
    const out = redactSensitive(JSON.stringify(arr), [], {});
    const parsed = JSON.parse(out) as string[];
    assert.equal(parsed.length, arr.length, `배열 길이가 유지되어야 한다: ${out}`);
  }

  // 이중 직렬화 JSON 경계
  const doubleTrailing = JSON.stringify({
    wrapped: JSON.stringify({ detail: 'Authorization: Basic ', status: 401 }),
  });
  const outDouble = redactSensitive(doubleTrailing, [], {});
  const innerParsed = JSON.parse((JSON.parse(outDouble) as { wrapped: string }).wrapped) as {
    detail: string;
    status: number;
  };
  assert.equal(innerParsed.status, 401);

  // 작은따옴표 컨테이너 경계
  const singleQuoted = "{ 'detail': 'Authorization: Basic ', 'status': 401 }";
  const outSingle = redactSensitive(singleQuoted, [], {});
  assert.ok(outSingle.includes("'status': 401"), `작은따옴표 컨테이너 후속 필드가 보존되어야 한다: ${outSingle}`);
});

test('#360-24 (C-M3·C-M4): 다중 토큰 스킴 짧은 영단어 뒤 시크릿/서명 마스킹 및 자유 텍스트 Basic czpz/cjpy 유효 Base64 마스킹·영단어 비오탐 검증', () => {
  // C-M3: 스킴 필수 인수 위치(sample) 및 중간 단어(nonce) 뒤 서명(deadbeef...) 전수 마스킹 + failed/status=401 보존
  const m3Cases: Array<{ name: string; input: string; expected: string; forbidden: string[] }> = [
    {
      name: 'ApiKey 2번째 짧은 영단어 시크릿(sample)',
      input: 'Authorization: ApiKey key_id sample',
      expected: 'Authorization=[REDACTED]',
      forbidden: ['key_id', 'sample'],
    },
    {
      name: 'HMAC-SHA256 4토큰 중 짧은 영단어 nonce 뒤 서명',
      input: 'Authorization: HMAC-SHA256 app_01 1700000000 nonce deadbeef9876543210',
      expected: 'Authorization=[REDACTED]',
      forbidden: ['app_01', '1700000000', 'nonce', 'deadbeef9876543210'],
    },
    {
      name: 'HMAC-SHA256 3토큰 중 짧은 영단어 nonce 뒤 서명',
      input: 'Authorization: HMAC-SHA256 1700000000 nonce deadbeef9876543210',
      expected: 'Authorization=[REDACTED]',
      forbidden: ['1700000000', 'nonce', 'deadbeef9876543210'],
    },
    {
      name: 'SharedKey 짧은 영단어 시크릿',
      input: 'Authorization: SharedKey acct secret',
      expected: 'Authorization=[REDACTED]',
      forbidden: ['acct', 'secret'],
    },
    {
      name: 'ApiKey 후속 failed status=401 문맥 보존',
      input: 'Authorization: ApiKey key_id_01 super_secret_99999 failed status=401',
      expected: 'Authorization=[REDACTED] failed status=401',
      forbidden: ['key_id_01', 'super_secret_99999'],
    },
    {
      name: 'HMAC-SHA256 4토큰 + failed 보존',
      input: 'Authorization: HMAC-SHA256 app_01 1700000000 nonce deadbeef9876543210 failed',
      expected: 'Authorization=[REDACTED] failed',
      forbidden: ['deadbeef9876543210'],
    },
  ];
  for (const tc of m3Cases) {
    const out = redactSensitive(tc.input, [], {});
    assert.equal(out, tc.expected, `[${tc.name}] 기대 결과 불일치: ${out}`);
    for (const leak of tc.forbidden) {
      assert.equal(out.includes(leak), false, `[${tc.name}] 누출 금지(${leak}): ${out}`);
    }
  }

  // C-M4: 소문자/Title-Case 유효 RFC 7617 Base64(s:s=czpz, r:r=cjpy, a:b=YTpi, u:p=dTpw, ab:cd=YWI6Y2Q, demo:demo=ZGVtbzpkZW1v) 전수 마스킹
  for (const cred of ['s:s', 'r:r', 'a:b', 'u:p', 'ab:cd', 'demo:demo', 'b:a', 'k:1']) {
    const b64 = Buffer.from(cred, 'utf8').toString('base64').replace(/=+$/, '');
    const out = redactSensitive(`Basic ${b64}`, [], {});
    assert.equal(out, 'Basic [REDACTED]', `유효 Base64(${cred} -> ${b64})는 마스킹되어야 한다: ${out}`);
  }

  // C-M4: 기존 영문 사전 충돌 단어(Title-Case·소문자·일반 단어) 오탐 0건 동시 유지
  const dictSafeWords = [
    'Only',
    'Onto',
    'Okta',
    'Otis',
    'Ogle',
    'Oils',
    'Oily',
    'Okla',
    'Omsk',
    'Lissajous',
    'Omnipotence',
    'Omnipotent',
    'azov',
    'azores',
    'fjords',
    'mode',
    'auth',
    'plan',
    'setup',
    'test',
  ];
  for (const w of dictSafeWords) {
    const input = `Basic ${w}`;
    assert.equal(redactSensitive(input, [], {}), input, `영문 단어 오탐 금지(${w})`);
  }
});

test('#360-25 (C-m1·C-m2): Digest 뒤 비-인증 로그 메타데이터 보존·알 수 없는 파라미터 보수 마스킹·WWW/Proxy-Authenticate 공개 챌린지 보존 검증', () => {
  // C-m1: Digest/AWS4/OAuth 뒤 비-인증 로그 메타데이터 보존
  assert.equal(
    redactSensitive(
      `Authorization: Digest username="alice", response="${SYNTH_DIGEST_RESPONSE}", status=401, retry=false, code=401, method=GET, path=/api/orders`,
      [],
      {},
    ),
    'Authorization=[REDACTED], status=401, retry=false, code=401, method=GET, path=/api/orders',
  );
  assert.equal(
    redactSensitive(
      'Authorization: AWS4-HMAC-SHA256 Credential=SYNTHKEY001/20261206/kr/s3/aws4_request, Signature=deadbeef123456, status=403, requestId=req-77',
      [],
      {},
    ),
    'Authorization=[REDACTED], status=403, requestId=req-77',
  );
  // Fail-Open 방지: 알 수 없는 커스텀 인증 시크릿 파라미터는 보수적으로 마스킹 유지
  const unknownParamOut = redactSensitive(
    `Authorization: Digest username="alice", response="${SYNTH_DIGEST_RESPONSE}", custom_secret="MY_CUSTOM_CRED_999", status=401`,
    [],
    {},
  );
  assert.equal(unknownParamOut, 'Authorization=[REDACTED], status=401');
  assert.equal(unknownParamOut.includes('MY_CUSTOM_CRED_999'), false);

  // C-m2: WWW-Authenticate / Proxy-Authenticate 공개 Digest/Basic 챌린지 헤더 보존
  const challengeHeaders = [
    `WWW-Authenticate: Digest realm="KIS", qop="auth", nonce="${SYNTH_DIGEST_NONCE}"`,
    'Proxy-Authenticate: Digest realm="proxy", qop="auth", algorithm=SHA-256',
    'WWW-Authenticate: Basic realm="KIS"',
    'Proxy-Authenticate: Basic realm="proxy"',
  ];
  for (const h of challengeHeaders) {
    assert.equal(redactSensitive(h, [], {}), h, `공개 챌린지 헤더가 보존되어야 한다: ${h}`);
  }
  // JSON 내부 WWW-Authenticate 공개 챌린지도 보존
  const jsonChallenge = JSON.stringify({
    header: `WWW-Authenticate: Digest realm="KIS", qop="auth", nonce="${SYNTH_DIGEST_NONCE}"`,
  });
  assert.equal(redactSensitive(jsonChallenge, [], {}), jsonChallenge);

  // 단, 챌린지 헤더에 클라이언트 자격증명 파라미터(username=/response=)가 섞이거나 요청 헤더(Authorization:)이면 100% 마스킹
  const leakedInChallenge = redactSensitive(
    `WWW-Authenticate: Digest username="alice", response="${SYNTH_DIGEST_RESPONSE}"`,
    [],
    {},
  );
  assert.equal(leakedInChallenge.includes('alice'), false);
  assert.equal(leakedInChallenge.includes(SYNTH_DIGEST_RESPONSE), false);

  const reqDigest = redactSensitive(
    `Authorization: Digest realm="KIS", qop="auth", nonce="${SYNTH_DIGEST_NONCE}", response="${SYNTH_DIGEST_RESPONSE}"`,
    [],
    {},
  );
  assert.equal(reqDigest, 'Authorization=[REDACTED]');
});

test('#360-26 (R5-m2 ReDoS·멱등성): 16→64→128KiB 5회 중앙값 선형성 및 R5 케이스 2·3패스 멱등성 검증', () => {
  const measureMedianMs = (fn: () => void, runs = 5): number => {
    const samples: number[] = [];
    for (let i = 0; i < runs; i += 1) {
      const t0 = performance.now();
      fn();
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    return samples[Math.floor(samples.length / 2)]!;
  };

  const payloadBuilders: Array<{ name: string; build: (bytes: number) => string; expectRedacted?: string }> = [
    {
      name: '이스케이프 탭 폭탄',
      build: (n) => `Authorization: Basic${'\\t'.repeat(Math.floor(n / 2))}${SYNTH_BASIC_USER_SECRET}`,
      expectRedacted: 'Authorization=[REDACTED]',
    },
    {
      name: 'WWW-Authenticate 공백 폭탄(R5-m1)',
      build: (n) => `WWW-Authenticate:${' '.repeat(n)}Digest realm="KIS", qop="auth"`,
    },
    {
      name: 'Basic 후행 점 불일치',
      build: (n) => `Basic ${'.'.repeat(n)}x`,
    },
    {
      name: 'Digest 연속 세미콜론',
      build: (n) => `Authorization: Digest qop=auth${';'.repeat(n)}response="deadbeef"`,
      expectRedacted: 'Authorization=[REDACTED]',
    },
  ];

  // 워밍업
  for (const pb of payloadBuilders) {
    redactSensitive(pb.build(1_024), [], {}, 4_096);
  }

  for (const pb of payloadBuilders) {
    const p16 = pb.build(16_384);
    const p64 = pb.build(65_536);
    const p128 = pb.build(131_072);

    let out128 = '';
    const med16 = measureMedianMs(() => {
      redactSensitive(p16, [], {}, 150_000);
    });
    const med64 = measureMedianMs(() => {
      redactSensitive(p64, [], {}, 150_000);
    });
    const med128 = measureMedianMs(() => {
      out128 = redactSensitive(p128, [], {}, 150_000);
    });

    if (pb.expectRedacted) {
      assert.equal(out128, pb.expectRedacted, `[${pb.name}] 128KiB 마스킹 결과 불일치`);
    }
    // 8배 입력 확대(16→128KiB) 시 Θ(N²)이면 64배 폭증; 중앙값 기준 넉넉한 선형 경계(16→128 ≤ max(80ms, med16 * 24) & 64→128 ≤ max(80ms, med64 * 6)) 검증
    assert.ok(
      med128 < Math.max(80, med16 * 24) && med128 < Math.max(80, med64 * 6),
      `[${pb.name}] 16→64→128KiB 중앙값이 선형 범위를 벗어나면 안 된다(16KiB=${med16.toFixed(2)}ms, 64KiB=${med64.toFixed(2)}ms, 128KiB=${med128.toFixed(2)}ms)`,
    );
  }

  const r5Stress = [
    JSON.stringify({ detail: 'Authorization: Negotiate\tExampleFixture123' }),
    JSON.stringify({ detail: 'Authorization: Basic ', status: 401 }),
    'Authorization: ApiKey key_id sample',
    'Authorization: HMAC-SHA256 app_01 1700000000 nonce deadbeef9876543210 failed',
    'Basic czpz and Basic cjpy and Basic Only',
    `Authorization: Digest username="alice", response="${SYNTH_DIGEST_RESPONSE}", status=401`,
    `WWW-Authenticate: Digest realm="KIS", qop="auth", nonce="${SYNTH_DIGEST_NONCE}"`,
  ];
  for (const raw of r5Stress) {
    const p1 = redactSensitive(raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    const p3 = redactSensitive(p2, [], {});
    assert.equal(p2, p1, `R5 2패스 멱등성 불일치: ${raw}`);
    assert.equal(p3, p2, `R5 3패스 멱등성 불일치: ${raw}`);
  }
});

test('#360-27 (R5-M1·R5-M2): 자유 텍스트 AWS4 \\t 이스케이프 일관성 및 pretty-print JSON 닫는 " 무결성 검증', () => {
  // R5-M1: JSON 문자열 내 \t 이스케이프 포함 AWS4-HMAC-SHA256 콜백 일관성
  const tabAws4Json = JSON.stringify({
    detail:
      'AWS4-HMAC-SHA256\tSignedHeaders\t=\thost,\tCredential\t=\tSYNTH/20261206/kr/s3/aws4_request,\tSignature\t=\tdeadbeef',
  });
  const outTabAws4 = redactSensitive(tabAws4Json, [], {});
  const parsedTabAws4 = JSON.parse(outTabAws4) as { detail: string };
  assert.equal(parsedTabAws4.detail, 'AWS4-HMAC-SHA256 [REDACTED]');
  assert.equal(outTabAws4.includes('SYNTH/20261206'), false);
  assert.equal(outTabAws4.includes('deadbeef'), false);

  // R5-M2: pretty-print JSON (객체 마지막/중간, 배열 마지막/중간, CRLF, 이중 직렬화 pretty JSON)
  const prettyObjects: string[] = [
    JSON.stringify({ detail: 'Authorization: Basic ' }, null, 2),
    JSON.stringify({ detail: 'Authorization: Basic ', status: 401 }, null, 2),
    JSON.stringify({ detail: 'Authorization: Bearer ' }, null, 2).replace(/\n/g, '\r\n'),
    JSON.stringify({ detail: 'Authorization: ' }, null, 2),
    JSON.stringify({ detail: 'Bearer ' }, null, 2),
    JSON.stringify({ detail: 'Basic ' }, null, 2),
    JSON.stringify(['Authorization: Basic '], null, 2),
    JSON.stringify(['Authorization: Basic ', 'ok'], null, 2),
    JSON.stringify(
      {
        wrapped: JSON.stringify({ detail: 'Authorization: Basic ', status: 401 }, null, 2),
      },
      null,
      2,
    ),
    JSON.stringify(
      { headers: `Authorization: HMAC-SHA256 1700000000 ${SYNTH_BASIC_USER_SECRET}` },
      null,
      2,
    ),
  ];

  for (const raw of prettyObjects) {
    const out = redactSensitive(raw, [], {});
    const parsed = JSON.parse(out) as Record<string, unknown> | unknown[];
    if (!Array.isArray(parsed) && typeof parsed.wrapped === 'string') {
      const inner = JSON.parse(parsed.wrapped) as { status: number };
      assert.equal(inner.status, 401);
    }
    assert.equal(out.includes(SYNTH_BASIC_USER_SECRET), false, `pretty JSON Base64 누출 금지: ${out}`);
  }

  // 일반 멀티라인 문장 `"secret"\nnext`는 여전히 정상 마스킹되어야 함
  const multilineQuoted = 'Authorization: Basic "dXNlcjpzZWNyZXQ="\nnext-line';
  const outMultiline = redactSensitive(multilineQuoted, [], {});
  assert.equal(outMultiline, 'Authorization=[REDACTED]\nnext-line');
});

test('#360-28 (R5-M3·R5-M4): 다중 토큰 필수 슬롯 종결어 소비 및 특수문자 포함 비밀번호 정규 RFC 7617 Base64 마스킹·충돌 8단어 비오탐 검증', () => {
  // R5-M3: 필수 슬롯 위치에서는 종결어(failed/error)여도 무조건 소비, 단 key=val(status=401) 및 필수 슬롯 이후 종결어는 보존
  assert.equal(redactSensitive('Authorization: ApiKey key_id failed', [], {}), 'Authorization=[REDACTED]');
  assert.equal(
    redactSensitive('Authorization: ApiKey key_id status=401', [], {}),
    'Authorization=[REDACTED] status=401',
  );
  assert.equal(
    redactSensitive('Authorization: HMAC-SHA256 app_01 1700000000 error deadbeef9876543210', [], {}),
    'Authorization=[REDACTED]',
  );
  assert.equal(
    redactSensitive('Authorization: HMAC-SHA256 app_01 1700000000 error deadbeef9876543210 failed status=401', [], {}),
    'Authorization=[REDACTED] failed status=401',
  );
  assert.equal(
    redactSensitive('Authorization: ApiKey key_id_01 super_secret_99999 failed status=401', [], {}),
    'Authorization=[REDACTED] failed status=401',
  );
  assert.equal(
    redactSensitive('Authorization: HMAC-SHA256 1700000000 nonce123 deadbeef9876543210 failed', [], {}),
    'Authorization=[REDACTED] failed',
  );

  // R5-M4: 비밀번호 특수문자(!, $, +, *, #, ?, ~, %) 포함 소문자/Title-Case Base64 자격증명 전수 마스킹
  const specialPassCreds = ['s:!', 'r:$', 's:+', 'b:*', 'c:#', 'b:c!', 's:s!', 'u:p#', 's:?', 's:~', 'a:%'];
  for (const cred of specialPassCreds) {
    const b64 = Buffer.from(cred, 'utf8').toString('base64').replace(/=+$/, '');
    const out = redactSensitive(`Basic ${b64}`, [], {});
    assert.equal(out, 'Basic [REDACTED]', `특수문자 비밀번호 Base64(${cred} -> ${b64}) 마스킹 필수: ${out}`);
  }

  // R5-M4: 실측 충돌 영단어 8종 및 일반 영단어 오탐 0건 유지
  for (const w of ['azov', 'Oils', 'Oily', 'Okla', 'Okta', 'Omsk', 'Only', 'Onto', 'azores', 'fjords', 'Ogle', 'Otis', 'Lissajous']) {
    assert.equal(redactSensitive(`Basic ${w}`, [], {}), `Basic ${w}`, `사전 충돌 단어 오탐 금지(${w})`);
  }
});

test('#360-29 (R5-M5·R5-m1): 메타데이터 뒤 후속 인증 파라미터 전수 마스킹, 32/128+ 공백 공개 챌린지 보존 및 R6 2·3패스 멱등성 검증', () => {
  // R5-M5: status=401 뒤에 나오는 response= / custom_secret= / Signature= / oauth_signature= 0바이트 잔존
  const rawMetaHeader = `Authorization: Digest username="alice", status=401, response="${SYNTH_DIGEST_RESPONSE}", custom_secret="XYZ_SECRET_999"`;
  const afterMetaHeader = redactSensitive(rawMetaHeader, [], {});
  assert.equal(afterMetaHeader, 'Authorization=[REDACTED], status=401, [REDACTED]');
  assert.equal(afterMetaHeader.includes('alice'), false);
  assert.equal(afterMetaHeader.includes(SYNTH_DIGEST_RESPONSE), false);
  assert.equal(afterMetaHeader.includes('XYZ_SECRET_999'), false);

  const rawMetaFreeDigest = `Digest username="alice", status=401, response="${SYNTH_DIGEST_RESPONSE}", custom_secret="XYZ_SECRET_999"`;
  const afterMetaFreeDigest = redactSensitive(rawMetaFreeDigest, [], {});
  assert.equal(afterMetaFreeDigest, 'Digest [REDACTED], status=401, [REDACTED]');

  const rawMetaOAuth =
    'OAuth realm="Example", oauth_consumer_key="ck-synth", status=401, oauth_signature="sg-synth"';
  const afterMetaOAuth = redactSensitive(rawMetaOAuth, [], {});
  assert.equal(afterMetaOAuth, 'OAuth [REDACTED], status=401, [REDACTED]');

  const rawMetaAws4 =
    'AWS4-HMAC-SHA256 SignedHeaders=host, status=403, Credential=SYNTHKEY001/20261206/kr/s3/aws4_request, Signature=deadbeef123456';
  const afterMetaAws4 = redactSensitive(rawMetaAws4, [], {});
  assert.equal(afterMetaAws4, 'AWS4-HMAC-SHA256 [REDACTED], status=403, [REDACTED]');

  // R5-m1: 공백 32개·128개 및 JSON \n 직후 WWW-Authenticate / Proxy-Authenticate 공개 챌린지 원문 보존
  for (const spaces of [32, 128]) {
    const ch1 = `WWW-Authenticate:${' '.repeat(spaces)}Digest realm="KIS", qop="auth", nonce="${SYNTH_DIGEST_NONCE}"`;
    assert.equal(redactSensitive(ch1, [], {}), ch1, `WWW-Authenticate 공백 ${spaces}개 보존 필요`);

    const ch2 = `Proxy-Authenticate:${' '.repeat(spaces)}Digest realm="proxy", qop="auth"`;
    assert.equal(redactSensitive(ch2, [], {}), ch2, `Proxy-Authenticate 공백 ${spaces}개 보존 필요`);
  }
  const jsonNewlineChallenge = JSON.stringify({
    headers: `HTTP/1.1 401\nWWW-Authenticate:${' '.repeat(64)}Digest realm="KIS", qop="auth"`,
  });
  assert.equal(redactSensitive(jsonNewlineChallenge, [], {}), jsonNewlineChallenge);

  // R6-m1: 원문(raw) 입력에서 raw → pass1 → pass2 → pass3 멱등성 실제 검증
  const r6Stress = [
    rawMetaHeader,
    rawMetaFreeDigest,
    rawMetaOAuth,
    rawMetaAws4,
    JSON.stringify({ detail: 'Authorization: Basic ' }, null, 2),
    'Authorization: ApiKey key_id failed',
    'Authorization: HMAC-SHA256 app_01 1700000000 error deadbeef9876543210 failed status=401',
    `WWW-Authenticate:${' '.repeat(64)}Digest realm="KIS", qop="auth"`,
  ];
  for (const raw of r6Stress) {
    const p1 = redactSensitive(raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    const p3 = redactSensitive(p2, [], {});
    assert.equal(p2, p1, `R6 2패스 멱등성 불일치: ${raw}`);
    assert.equal(p3, p2, `R6 3패스 멱등성 불일치: ${raw}`);
  }
});

test('#360-30 (R6-M1·R6-M2·R6-M3): 단일 = 패딩 소문자 Basic Base64, OAuth 중간 메타데이터, 커스텀 스킴 첫 파라미터 code=/host=/path= 마스킹 검증', () => {
  // R6-M1: 소문자 7/11/15/19자 + 단일 '=' 패딩 유효 RFC 7617 Base64 전수 마스킹
  const lowerSinglePadCreds = ['s:srh', 's:srhsrh', 's:srhsrhsrh', 's:srhsrhsrhsrh', 'r:rsh', 'or:sa'];
  for (const cred of lowerSinglePadCreds) {
    const b64 = Buffer.from(cred, 'utf8').toString('base64');
    assert.ok(b64.endsWith('=') && !b64.endsWith('=='), `단일 '=' 패딩 픽스처 확인(${cred} -> ${b64})`);
    assert.equal(
      redactSensitive(`Basic ${b64}`, [], {}),
      'Basic [REDACTED]',
      `단일 '=' 패딩 Base64(${cred} -> ${b64}) 마스킹 필수`,
    );
  }
  // 순수 소문자 단일 '=' 패딩(7/11/15/19자 + '=') 정규식 일치 확인
  for (const cred of ['s:srh', 's:srhsrh', 's:srhsrhsrh', 's:srhsrhsrhsrh']) {
    const b64 = Buffer.from(cred, 'utf8').toString('base64');
    assert.match(b64, /^[a-z]{2,20}=$/, `순수 소문자 단일 '=' 패딩 확인(${cred} -> ${b64})`);
  }
  // R6-M1: HTTP 챌린지 속성 전종 비오탐 유지
  for (const attr of [
    'WWW-Authenticate: Basic realm="KIS"',
    'WWW-Authenticate: Basic charset="UTF-8"',
    'WWW-Authenticate: Basic domain="https://api.example.test"',
    'WWW-Authenticate: Basic algorithm="SHA-256"',
    'WWW-Authenticate: Basic stale="false"',
    'WWW-Authenticate: Basic opaque="abc"',
    'WWW-Authenticate: Basic nonce="xyz"',
    'WWW-Authenticate: Basic qop="auth"',
  ]) {
    assert.equal(redactSensitive(attr, [], {}), attr, `HTTP 챌린지 속성 오탐 금지: ${attr}`);
  }

  // R6-M2: 자유 텍스트 OAuth 선행 realm과 oauth_* 사이 메타데이터(status=401 등) 허용 + 비-OAuth 문구 보존
  const oauthInterleaved =
    'OAuth realm="Example", status=401, oauth_token="tk-synth", oauth_signature="sg-synth"';
  const outOAuth = redactSensitive(oauthInterleaved, [], {});
  assert.equal(outOAuth, 'OAuth [REDACTED], status=401, [REDACTED]');
  assert.equal(outOAuth.includes('tk-synth'), false);
  assert.equal(outOAuth.includes('sg-synth'), false);
  assert.equal(redactSensitive(outOAuth, [], {}), outOAuth);

  for (const safeOAuth of [
    'OAuth status=401',
    'OAuth version=2',
    'WWW-Authenticate: OAuth realm="Example", error="invalid_token"',
  ]) {
    assert.equal(redactSensitive(safeOAuth, [], {}), safeOAuth, `oauth_* 키 없는 문구 오탐 금지: ${safeOAuth}`);
  }

  // R6-M3: 명시적 Authorization/Proxy-Authorization 헤더의 첫 파라미터(index===0)는 stop-list 키여도 무조건 마스킹
  assert.equal(
    redactSensitive('Authorization: CustomScheme code=secret_code_123', [], {}),
    'Authorization=[REDACTED]',
  );
  assert.equal(
    redactSensitive('Proxy-Authorization: OAuth2 code=secret_code_123, status=401', [], {}),
    'Proxy-Authorization=[REDACTED], status=401',
  );
  assert.equal(
    redactSensitive('Authorization: Custom host=secret_host_val', [], {}),
    'Authorization=[REDACTED]',
  );
  assert.equal(
    redactSensitive('Authorization: Custom path=secret_path_val, retry=false', [], {}),
    'Authorization=[REDACTED], retry=false',
  );

  // R7 신규 케이스 2·3패스 멱등성 검증
  const r7Stress = [
    'Basic czpzcmg=',
    'Basic czpzcmhzcmg=',
    oauthInterleaved,
    'OAuth status=401, oauth_token="tk-synth", oauth_signature="sg-synth"',
    'Authorization: CustomScheme code=secret_code_123',
    'Proxy-Authorization: OAuth2 code=secret_code_123, status=401',
    'Authorization: Custom host=secret_host_val',
    'Authorization: Custom path=secret_path_val, retry=false',
  ];
  for (const raw of r7Stress) {
    const p1 = redactSensitive(raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    const p3 = redactSensitive(p2, [], {});
    assert.equal(p2, p1, `R7 2패스 멱등성 불일치: ${raw}`);
    assert.equal(p3, p2, `R7 3패스 멱등성 불일치: ${raw}`);
  }
});

test('#360-31 (R7-M1): OAuth·Digest·Authorization·커스텀 BWS 실패/불일치 경로 및 다중 미매칭 앵커 16→64→128KiB O(N) 선형성 검증', () => {
  // 기능 경계 검증: 중복 OAuth 키워드·비-OAuth 중첩·실패 꼬리
  assert.equal(
    redactSensitive('OAuth OAuth oauth_token="tk-synth"', [], {}),
    'OAuth OAuth [REDACTED]',
  );
  assert.equal(
    redactSensitive('OAuth a=OAuth oauth_token="tk-synth"', [], {}),
    'OAuth a=OAuth [REDACTED]',
  );
  const unchangedOAuthCases = [
    'OAuth realm="x", status=401 OAuth realm="y", status=401',
    'OAuth realm=   =',
    'OAuth a="OAuth x=1", status=401',
    'OAuth status = 401, retry = false',
  ];
  for (const raw of unchangedOAuthCases) {
    assert.equal(redactSensitive(raw, [], {}), raw, `oauth_* 없는 입력 오탐 금지: ${raw}`);
  }

  // 16 / 64 / 128 KiB 5회 중앙값(워밍업 3회 제외) 선형성 검증
  const measureMedian5 = (fn: () => void): number => {
    for (let i = 0; i < 3; i += 1) fn();
    const samples: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const t0 = performance.now();
      fn();
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    return samples[2]!;
  };

  const r8Builders: Array<{
    name: string;
    build: (bytes: number) => string;
    verify?: (out: string, raw: string) => void;
  }> = [
    {
      name: '정상 OAuth BWS 목록',
      build: (n) =>
        `OAuth realm="Ex", ${'status=401, '.repeat(Math.floor(n / 12))}oauth_token="tk-synth"`,
      verify: (out) => {
        assert.equal(out.includes('tk-synth'), false);
        assert.ok(out.startsWith('OAuth [REDACTED], status=401'));
      },
    },
    {
      name: 'OAuth 공백 홍수 + "=" 실패 꼬리',
      build: (n) => `OAuth realm=${' '.repeat(n)}=`,
      verify: (out, raw) => assert.equal(out, raw),
    },
    {
      name: 'OAuth 이스케이프 \\t 홍수 + "=" 실패 꼬리',
      build: (n) => `OAuth realm=${'\\t'.repeat(Math.floor(n / 2))}=`,
      verify: (out, raw) => assert.equal(out, raw),
    },
    {
      name: 'OAuth 공백 홍수 + JSON ":" 불일치 꼬리',
      build: (n) => `OAuth realm=${' '.repeat(Math.floor(n / 2))}"${' '.repeat(Math.floor(n / 2))}:`,
      verify: (out, raw) => assert.equal(out, raw),
    },
    {
      name: 'oauth_* 없는 대량 BWS 파라미터 목록',
      build: (n) => `OAuth ${'status = 401, '.repeat(Math.floor(n / 14))}end = 1`,
      verify: (out, raw) => assert.equal(out, raw),
    },
    {
      name: '다중 미매칭 OAuth 앵커 반복',
      build: (n) => 'OAuth realm="x", status=401 '.repeat(Math.floor(n / 28)),
      verify: (out, raw) => assert.equal(out, raw),
    },
    {
      name: '커스텀 스킴 BWS 실패 경로',
      build: (n) => `Authorization: CustomScheme code =${' '.repeat(n)}=`,
      verify: (out) => assert.ok(out.startsWith('Authorization=[REDACTED] =')),
    },
  ];

  const MAX_LEN = 256 * 1024;
  for (const b of r8Builders) {
    const s16 = b.build(16_384);
    const s64 = b.build(65_536);
    const s128 = b.build(131_072);
    let out128 = '';
    const m16 = measureMedian5(() => {
      redactSensitive(s16, [], {}, MAX_LEN);
    });
    const m64 = measureMedian5(() => {
      redactSensitive(s64, [], {}, MAX_LEN);
    });
    const m128 = measureMedian5(() => {
      out128 = redactSensitive(s128, [], {}, MAX_LEN);
    });
    b.verify?.(out128, s128);
    // Θ(N²)이면 16→128KiB에서 64배 폭증(수천~수만 ms); 선형 예산(80ms 이내 & 선형 배율 범위) 엄격 검증
    assert.ok(
      m128 < 80 && m128 < Math.max(25, m16 * 20) && m128 < Math.max(25, m64 * 5),
      `[${b.name}] 16→64→128KiB 선형성 초과(16KiB=${m16.toFixed(2)}ms, 64KiB=${m64.toFixed(2)}ms, 128KiB=${m128.toFixed(2)}ms)`,
    );
  }
});

test('#360-32 (R7-M2): 커스텀 스킴 첫 파라미터 BWS 전 변형 마스킹·Base64 패딩 보존·JSON 무결성·3패스 멱등성 검증', () => {
  const customCases: Array<{
    name: string;
    raw: string;
    expected: string;
    forbiddenSecrets: string[];
    checkJson?: 'single' | 'double';
  }> = [
    {
      name: '양쪽 공백 BWS',
      raw: 'Authorization: CustomScheme code = secret_code_123',
      expected: 'Authorization=[REDACTED]',
      forbiddenSecrets: ['secret_code_123'],
    },
    {
      name: '왼쪽만 공백 BWS',
      raw: 'Authorization: CustomScheme code =secret_code_123',
      expected: 'Authorization=[REDACTED]',
      forbiddenSecrets: ['secret_code_123'],
    },
    {
      name: '오른쪽만 공백 BWS(code=)',
      raw: 'Authorization: CustomScheme code= secret_code_123',
      expected: 'Authorization=[REDACTED]',
      forbiddenSecrets: ['secret_code_123'],
    },
    {
      name: '오른쪽만 공백 BWS(3자 key=·camelCase accessToken=·TitleCase Session=)',
      raw: 'Authorization: CustomScheme key= secret_k1\nAuthorization: CustomScheme accessToken= secret_k2\nAuthorization: CustomScheme Session= secret_k3',
      expected: 'Authorization=[REDACTED]\nAuthorization=[REDACTED]\nAuthorization=[REDACTED]',
      forbiddenSecrets: ['secret_k1', 'secret_k2', 'secret_k3'],
    },
    {
      name: '오른쪽만 공백 BWS + Base64 값',
      raw: `Authorization: CustomScheme code= ${SYNTH_BASIC_USER_SECRET}`,
      expected: 'Authorization=[REDACTED]',
      forbiddenSecrets: [SYNTH_BASIC_USER_SECRET],
    },
    {
      name: '인용 값("..."·\'...\'·이스케이프 \')',
      raw: [
        'Authorization: CustomScheme code = "secret_code_123"',
        "Authorization: CustomScheme code = 'secret_code_456'",
        'Authorization: CustomScheme code= "secret_code_789"',
        "Authorization: CustomScheme code = 'sec\\'ret_000', status=401",
      ].join('\n'),
      expected: [
        'Authorization=[REDACTED]',
        'Authorization=[REDACTED]',
        'Authorization=[REDACTED]',
        'Authorization=[REDACTED], status=401',
      ].join('\n'),
      forbiddenSecrets: ['secret_code_123', 'secret_code_456', 'secret_code_789', 'ret_000'],
    },
    {
      name: 'JSON 직렬화 Authorization 키',
      raw: JSON.stringify({ Authorization: 'CustomScheme code = "secret_code_123"' }),
      expected: '{"Authorization":"[REDACTED]"}',
      forbiddenSecrets: ['secret_code_123'],
      checkJson: 'single',
    },
    {
      name: 'JSON 직렬화 msg 내 Authorization 커스텀 BWS',
      raw: JSON.stringify({ msg: 'Authorization: CustomScheme code = "secret_code_123"' }),
      expected: '{"msg":"Authorization=[REDACTED]"}',
      forbiddenSecrets: ['secret_code_123'],
      checkJson: 'single',
    },
    {
      name: '이중 직렬화 JSON Authorization 키',
      raw: JSON.stringify(
        JSON.stringify({ Authorization: 'CustomScheme code = "secret_code_123"' }),
      ),
      expected: JSON.stringify(JSON.stringify({ Authorization: '[REDACTED]' })),
      forbiddenSecrets: ['secret_code_123'],
      checkJson: 'double',
    },
    {
      name: '이중 직렬화 JSON msg 내 Authorization 커스텀 BWS',
      raw: JSON.stringify(
        JSON.stringify({ msg: 'Authorization: CustomScheme code = "secret_code_123"' }),
      ),
      expected: JSON.stringify(JSON.stringify({ msg: 'Authorization=[REDACTED]' })),
      forbiddenSecrets: ['secret_code_123'],
      checkJson: 'double',
    },
    {
      name: '실제 탭 및 JSON 이스케이프 \\t BWS',
      raw: 'Authorization: CustomScheme code\t=\tsecret_tab_1',
      expected: 'Authorization=[REDACTED]',
      forbiddenSecrets: ['secret_tab_1'],
    },
    {
      name: 'JSON 문자열 내 이스케이프 \\t BWS',
      raw: '{"msg":"Authorization: CustomScheme code\\t=\\tsecret_tab_2"}',
      expected: '{"msg":"Authorization=[REDACTED]"}',
      forbiddenSecrets: ['secret_tab_2'],
      checkJson: 'single',
    },
    {
      name: 'Proxy-Authorization 및 후속 status=401·realm/token·세미콜론',
      raw: [
        'Proxy-Authorization: CustomScheme code = secret_code_123, status=401',
        'Authorization: CustomScheme realm = "Example", token = secret_tok',
        'Authorization: CustomScheme code = secret_code_123; status=401',
        'Authorization: CustomScheme code = secret_code_123; token = secret_tok; status=401',
      ].join('\n'),
      expected: [
        'Proxy-Authorization=[REDACTED], status=401',
        'Authorization=[REDACTED]',
        'Authorization=[REDACTED]; status=401',
        'Authorization=[REDACTED]; status=401',
      ].join('\n'),
      forbiddenSecrets: ['secret_code_123', 'secret_tok'],
    },
    {
      name: '빈 첫 값 + 후속 파라미터',
      raw: 'Authorization: CustomScheme code = , token = secret_tok',
      expected: 'Authorization=[REDACTED]',
      forbiddenSecrets: ['secret_tok'],
    },
    {
      name: '말미 잘린 JSON 내 커스텀 BWS 닫는 " 보존',
      raw: '{"msg":"Authorization: CustomScheme code = "}',
      expected: '{"msg":"Authorization=[REDACTED]"}',
      forbiddenSecrets: [],
      checkJson: 'single',
    },
    {
      name: '말미 잘린 이중 직렬화 JSON 닫는 \\" 보존',
      raw: JSON.stringify(JSON.stringify({ msg: 'Authorization: CustomScheme code = ' })),
      expected: JSON.stringify(JSON.stringify({ msg: 'Authorization=[REDACTED]' })),
      forbiddenSecrets: [],
      checkJson: 'double',
    },
    {
      name: 'Base64 단일 = 패딩 + status=401 보존',
      raw: `Authorization: CustomToken ${SYNTH_BASIC_USER_SECRET} status=401`,
      expected: 'Authorization=[REDACTED] status=401',
      forbiddenSecrets: [SYNTH_BASIC_USER_SECRET],
    },
    {
      name: 'Base64 이중 == 패딩 + method=GET 보존',
      raw: 'Authorization: CustomToken YWJjZA== method=GET',
      expected: 'Authorization=[REDACTED] method=GET',
      forbiddenSecrets: ['YWJjZA=='],
    },
    {
      name: 'Base64 단일 = 패딩 + from IP 평문 꼬리 보존',
      raw: `Authorization: CustomToken ${SYNTH_BASIC_USER_SECRET} from 10.0.0.1`,
      expected: 'Authorization=[REDACTED] from 10.0.0.1',
      forbiddenSecrets: [SYNTH_BASIC_USER_SECRET],
    },
    {
      name: '소문자 단일 = 패딩 Base64 + from IP 보존',
      raw: 'Authorization: CustomToken czpzcmg= from 10.0.0.1',
      expected: 'Authorization=[REDACTED] from 10.0.0.1',
      forbiddenSecrets: ['czpzcmg='],
    },
    {
      name: '기존 단일 토큰 커스텀 스킴 회귀 유지',
      raw: 'Authorization: CustomScheme opaque_secret_token',
      expected: 'Authorization=[REDACTED]',
      forbiddenSecrets: ['opaque_secret_token'],
    },
  ];

  for (const tc of customCases) {
    const p1 = redactSensitive(tc.raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    const p3 = redactSensitive(p2, [], {});
    assert.equal(p1, tc.expected, `[${tc.name}] 1패스 기대값 불일치`);
    assert.equal(p2, p1, `[${tc.name}] 2패스 멱등성 불일치`);
    assert.equal(p3, p2, `[${tc.name}] 3패스 멱등성 불일치`);
    for (const secret of tc.forbiddenSecrets) {
      assert.equal(p1.includes(secret), false, `[${tc.name}] 시크릿 원문 누출(${secret}): ${p1}`);
    }
    if (tc.checkJson === 'single') {
      assert.doesNotThrow(() => JSON.parse(p1), `[${tc.name}] JSON.parse 무결성 실패: ${p1}`);
    } else if (tc.checkJson === 'double') {
      assert.doesNotThrow(
        () => JSON.parse(JSON.parse(p1) as string),
        `[${tc.name}] 이중 직렬화 JSON.parse 무결성 실패: ${p1}`,
      );
    }
  }
});

test('#360-33 (R8-M1): 첫/중간 파라미터 값 파싱 실패 후 같은 목록 후속 자격증명 단방향 복구 및 16→64→128KiB O(N) 선형성 검증', () => {
  const recoveryCases: Array<{ raw: string; expected: string; forbidden: string[] }> = [
    {
      raw: 'OAuth realm=   =, oauth_token="SAMPLE"',
      expected: 'OAuth [REDACTED]',
      forbidden: ['SAMPLE'],
    },
    {
      raw: 'Digest realm=   =, response="SAMPLE"',
      expected: 'Digest [REDACTED]',
      forbidden: ['SAMPLE'],
    },
    {
      raw: 'Authorization: OAuth realm=   =, oauth_token="SAMPLE"',
      expected: 'Authorization=[REDACTED]',
      forbidden: ['SAMPLE'],
    },
    {
      raw: 'Authorization: CustomScheme bad=   =, token="SAMPLE"',
      expected: 'Authorization=[REDACTED]',
      forbidden: ['SAMPLE'],
    },
    {
      raw: 'OAuth realm="Ex", bad=   =, status=401, oauth_token="SAMPLE"',
      expected: 'OAuth [REDACTED], status=401, [REDACTED]',
      forbidden: ['SAMPLE'],
    },
    {
      raw: 'OAuth realm=   =, status=401',
      expected: 'OAuth realm=   =, status=401',
      forbidden: [],
    },
    {
      raw: 'Authorization: CustomToken YWJjZA== from 10.0.0.1, retry=3',
      expected: 'Authorization=[REDACTED] from 10.0.0.1, retry=3',
      forbidden: ['YWJjZA=='],
    },
  ];

  for (const tc of recoveryCases) {
    const p1 = redactSensitive(tc.raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    const p3 = redactSensitive(p2, [], {});
    assert.equal(p1, tc.expected, `[R8-M1] 기대값 불일치: ${tc.raw}`);
    assert.equal(p2, p1, `[R8-M1] 2패스 멱등성 불일치: ${tc.raw}`);
    assert.equal(p3, p2, `[R8-M1] 3패스 멱등성 불일치: ${tc.raw}`);
    for (const secret of tc.forbidden) {
      assert.equal(p1.includes(secret), false, `[R8-M1] 시크릿 누출(${secret}): ${p1}`);
    }
  }

  // 실패 복구 반복 경로 16/64/128KiB 5회 중앙값(워밍업 3회 제외) O(N) 검증
  const measureMedian5 = (fn: () => void): number => {
    for (let i = 0; i < 3; i += 1) fn();
    const samples: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const t0 = performance.now();
      fn();
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    return samples[2]!;
  };

  const MAX_LEN = 256 * 1024;
  const recoveryBench: Array<{ name: string; build: (n: number) => string; expectNoLeak?: string }> = [
    {
      name: 'OAuth realm=   =, 반복(비-OAuth)',
      build: (n) => `OAuth ${'realm=   =, '.repeat(Math.floor(n / 12))}status=401`,
    },
    {
      name: 'OAuth realm=   =, 반복 + 말미 oauth_token',
      build: (n) => `OAuth ${'realm=   =, '.repeat(Math.floor(n / 12))}oauth_token="SAMPLE"`,
      expectNoLeak: 'SAMPLE',
    },
    {
      name: '다중 미매칭 OAuth realm=   =, status=401 앵커',
      build: (n) => 'OAuth realm=   =, status=401 '.repeat(Math.floor(n / 29)),
    },
  ];

  for (const b of recoveryBench) {
    const s16 = b.build(16_384);
    const s64 = b.build(65_536);
    const s128 = b.build(131_072);
    let out128 = '';
    const m16 = measureMedian5(() => {
      redactSensitive(s16, [], {}, MAX_LEN);
    });
    const m64 = measureMedian5(() => {
      redactSensitive(s64, [], {}, MAX_LEN);
    });
    const m128 = measureMedian5(() => {
      out128 = redactSensitive(s128, [], {}, MAX_LEN);
    });
    if (b.expectNoLeak) {
      assert.equal(out128.includes(b.expectNoLeak), false, `[${b.name}] 말미 시크릿 누출 금지`);
    }
    assert.ok(
      m128 < 80 && m128 < Math.max(25, m16 * 20) && m128 < Math.max(25, m64 * 5),
      `[${b.name}] 16→64→128KiB 선형성 초과(16KiB=${m16.toFixed(2)}ms, 64KiB=${m64.toFixed(2)}ms, 128KiB=${m128.toFixed(2)}ms)`,
    );
  }
});

test('#360-34 (R8-M2): 커스텀 스킴 오른쪽 공백 BWS(<lhs>= <rhs>) 혼합 대소문자·숫자 키 fail-closed 마스킹 및 검증된 Base64 로그 꼬리 보존 검증', () => {
  const mustMaskCases = [
    'Authorization: CustomScheme APIKey1= SAMPLE',
    'Authorization: CustomScheme Secret1= SAMPLE',
    'Authorization: CustomScheme MyTok12= SAMPLE',
    'Authorization: CustomScheme AuthID1= SAMPLE',
    'Authorization: CustomScheme key= SAMPLE',
    'Authorization: CustomScheme tok= SAMPLE',
    'Authorization: CustomScheme sig= SAMPLE',
    'Authorization: CustomScheme pwd= SAMPLE',
    'Authorization: CustomScheme jwt= SAMPLE',
    'Authorization: CustomScheme api_key= SAMPLE',
    `Authorization: CustomToken ${SYNTH_BASIC_USER_SECRET} SAMPLE`,
  ];
  for (const raw of mustMaskCases) {
    const p1 = redactSensitive(raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    const p3 = redactSensitive(p2, [], {});
    assert.equal(p1, 'Authorization=[REDACTED]', `[R8-M2] fail-closed 마스킹 필수: ${raw}`);
    assert.equal(p1.includes('SAMPLE'), false, `[R8-M2] SAMPLE 누출 금지: ${p1}`);
    assert.equal(p2, p1);
    assert.equal(p3, p2);
  }

  // Proxy-Authorization + 후속 메타데이터 보존
  const proxyRaw = 'Proxy-Authorization: CustomScheme APIKey1= SAMPLE, status=401';
  const proxyOut = redactSensitive(proxyRaw, [], {});
  assert.equal(proxyOut, 'Proxy-Authorization=[REDACTED], status=401');
  assert.equal(redactSensitive(proxyOut, [], {}), proxyOut);

  // 검증된 비민감 로그 꼬리는 정확히 보존
  const preservedTailCases: Array<[string, string]> = [
    [`Authorization: CustomToken ${SYNTH_BASIC_USER_SECRET} status=401`, 'Authorization=[REDACTED] status=401'],
    ['Authorization: CustomToken YWJjZA== method=GET', 'Authorization=[REDACTED] method=GET'],
    [`Authorization: CustomToken ${SYNTH_BASIC_USER_SECRET} from 10.0.0.1`, 'Authorization=[REDACTED] from 10.0.0.1'],
    ['Authorization: CustomToken czpzcmg= from 10.0.0.1', 'Authorization=[REDACTED] from 10.0.0.1'],
  ];
  for (const [raw, expected] of preservedTailCases) {
    const p1 = redactSensitive(raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    const p3 = redactSensitive(p2, [], {});
    assert.equal(p1, expected, `[R8-M2] Base64 꼬리 보존 불일치: ${raw}`);
    assert.equal(p2, p1);
    assert.equal(p3, p2);
  }
});

test('#360-35 (R8-M3): 직렬화 깊이 0/1/2 × 8종 값 매트릭스(CustomScheme·OAuth·Digest·AWS4·Bearer·Basic) 168조합 + 이중 JSON 파싱 무결성·비오탐·3패스 멱등성 검증', () => {
  const valueFixtures: Array<{ name: string; value: string }> = [
    { name: 'unquoted', value: 'SAMPLE' },
    { name: 'dquote', value: '"SAMPLE"' },
    { name: 'squote', value: "'SAMPLE'" },
    { name: 'unclosed-dq', value: '"SAMPLE' },
    { name: 'unclosed-sq', value: "'SAMPLE" },
    { name: 'esc-dq', value: '"a\\"SAMPLE"' },
    { name: 'esc-sq', value: "'a\\'SAMPLE'" },
    { name: 'tab', value: '\tSAMPLE' },
  ];

  const schemeTemplates: Array<{ name: string; build: (v: string) => string }> = [
    { name: 'CustomScheme', build: (v) => `Authorization: CustomScheme code = ${v}` },
    { name: 'OAuth', build: (v) => `OAuth oauth_token = ${v}` },
    { name: 'Digest', build: (v) => `Digest response = ${v}` },
    { name: 'AWS4-HMAC-SHA256', build: (v) => `AWS4-HMAC-SHA256 Signature = ${v}` },
    { name: 'Authorization-Bearer', build: (v) => `Authorization: Bearer ${v}` },
    { name: 'FreeText-Bearer', build: (v) => `Bearer ${v}` },
    { name: 'Authorization-Basic', build: (v) => `Authorization: Basic ${v}` },
  ];

  for (const scheme of schemeTemplates) {
    for (const vf of valueFixtures) {
      const base = scheme.build(vf.value);
      const depthVariants: Array<{ depth: 0 | 1 | 2; raw: string }> = [
        { depth: 0, raw: base },
        { depth: 1, raw: JSON.stringify({ msg: base }) },
        { depth: 2, raw: JSON.stringify(JSON.stringify({ msg: base })) },
      ];
      for (const dv of depthVariants) {
        const p1 = redactSensitive(dv.raw, [], {});
        const p2 = redactSensitive(p1, [], {});
        const p3 = redactSensitive(p2, [], {});
        assert.equal(
          p1.includes('SAMPLE'),
          false,
          `[R8-M3 ${scheme.name} d=${dv.depth} ${vf.name}] SAMPLE 누출 금지: ${p1}`,
        );
        assert.equal(p2, p1, `[R8-M3 ${scheme.name} d=${dv.depth} ${vf.name}] 2패스 멱등성 실패`);
        assert.equal(p3, p2, `[R8-M3 ${scheme.name} d=${dv.depth} ${vf.name}] 3패스 멱등성 실패`);
        if (dv.depth >= 1) {
          assert.doesNotThrow(() => {
            let cur: unknown = p1;
            for (let i = 0; i < dv.depth; i += 1) {
              cur = JSON.parse(cur as string);
            }
          }, `[R8-M3 ${scheme.name} d=${dv.depth} ${vf.name}] ${dv.depth}회 JSON.parse 실패: ${p1}`);
        }
      }
    }
  }

  // FreeText Basic 깊이 0/1/2 검증 (실제 Base64 자격증명)
  for (const v of [
    SYNTH_BASIC_USER_SECRET,
    `"${SYNTH_BASIC_USER_SECRET}"`,
    `'${SYNTH_BASIC_USER_SECRET}'`,
    `\t${SYNTH_BASIC_USER_SECRET}`,
  ]) {
    const base = `Basic ${v}`;
    for (const [d, raw] of [
      [0, base],
      [1, JSON.stringify({ msg: base })],
      [2, JSON.stringify(JSON.stringify({ msg: base }))],
    ] as const) {
      const p1 = redactSensitive(raw, [], {});
      assert.equal(p1.includes(SYNTH_BASIC_USER_SECRET), false, `[FreeBasic d=${d}] 누출 금지: ${p1}`);
      assert.equal(redactSensitive(p1, [], {}), p1);
      if (d >= 1) {
        assert.doesNotThrow(() => {
          let cur: unknown = p1;
          for (let i = 0; i < d; i += 1) cur = JSON.parse(cur as string);
        }, `[FreeBasic d=${d}] JSON.parse 실패: ${p1}`);
      }
    }
  }

  // 다중 JSON 필드 내 미닫힌 인용 + 말미 리터럴 백슬래시 + 짝수 백슬래시 비오탐 회귀 방지
  const multiFieldD2Dq = JSON.stringify(
    JSON.stringify({ msg: 'Authorization: CustomScheme code = "SAMPLE', other: 'keep_me' }),
  );
  const outMultiDq = redactSensitive(multiFieldD2Dq, [], {});
  assert.equal(outMultiDq.includes('SAMPLE'), false);
  assert.equal((JSON.parse(JSON.parse(outMultiDq) as string) as { other: string }).other, 'keep_me');

  const multiFieldD2Sq = JSON.stringify(
    JSON.stringify({ msg: "Authorization: CustomScheme code = 'SAMPLE", other: 'keep_me' }),
  );
  const outMultiSq = redactSensitive(multiFieldD2Sq, [], {});
  assert.equal(outMultiSq.includes('SAMPLE'), false);
  assert.equal((JSON.parse(JSON.parse(outMultiSq) as string) as { other: string }).other, 'keep_me');

  // depth=1/2에서 원본 'a\\' 뒤 닫는 "'"은 status=401을 침범하지 않는다
  const d1LiteralBsSq = JSON.stringify({
    msg: "Authorization: CustomScheme code = 'a\\\\' status=401",
  });
  const outD1BsSq = redactSensitive(d1LiteralBsSq, [], {});
  assert.equal((JSON.parse(outD1BsSq) as { msg: string }).msg, 'Authorization=[REDACTED] status=401');

  const d2LiteralBsSq = JSON.stringify(
    JSON.stringify({ msg: "Authorization: CustomScheme code = 'a\\\\' status=401" }),
  );
  const outD2BsSq = redactSensitive(d2LiteralBsSq, [], {});
  assert.equal(
    (JSON.parse(JSON.parse(outD2BsSq) as string) as { msg: string }).msg,
    'Authorization=[REDACTED] status=401',
  );
});

test('#360-36 (R9-M1): 평문 선행 미닫힌 큰따옴표·깨진 1행 NDJSON에서 JsonDepthCursor 깊이 오판 방지 및 2행 JSON 무결성 검증', () => {
  const plainQuoteCases = [
    'incomplete " context Authorization: CustomScheme code = "SAMPLE"',
    'incomplete " context Authorization: Bearer SAMPLE',
    'note: "unclosed plain text Authorization: CustomScheme code = "SAMPLE"',
    'say "hi there Authorization: CustomScheme code = \'SAMPLE\'',
    '"broken line\nAuthorization: CustomScheme code = "SAMPLE"',
    '{"bad": "unclosed\nAuthorization: CustomScheme code = "SAMPLE"',
  ];
  for (const raw of plainQuoteCases) {
    const p1 = redactSensitive(raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    const p3 = redactSensitive(p2, [], {});
    assert.equal(p1.includes('SAMPLE'), false, `[R9-M1] 평문 선행 " 뒤 SAMPLE 누출 금지: ${p1}`);
    assert.equal(p2, p1, `[R9-M1] 2패스 멱등성 불일치: ${raw}`);
    assert.equal(p3, p2, `[R9-M1] 3패스 멱등성 불일치: ${raw}`);
  }

  // NDJSON 1행 깨진 JSON 뒤 2행 정상 JSON 마스킹 및 JSON.parse 무결성
  const ndjson = '{"bad": "unclosed\n{"msg":"Authorization: CustomScheme code = \\"SAMPLE\\""}';
  const outNdjson = redactSensitive(ndjson, [], {});
  assert.equal(outNdjson.includes('SAMPLE'), false);
  const line2 = outNdjson.split('\n')[1]!;
  assert.equal((JSON.parse(line2) as { msg: string }).msg, 'Authorization=[REDACTED]');
  assert.equal(redactSensitive(outNdjson, [], {}), outNdjson);

  // 정상 JSON 닫는 " 보존 회귀 확인
  const trailingJson = '{"msg":"Authorization: CustomScheme code = "}';
  const outTrailing = redactSensitive(trailingJson, [], {});
  assert.equal(outTrailing, '{"msg":"Authorization=[REDACTED]"}');
  assert.doesNotThrow(() => JSON.parse(outTrailing));
});

test('#360-37 (R9-M2): 커스텀 스킴 <lhs>= <종결어> 단독·민감키 이름 fail-closed 마스킹 및 검증된 Base64+로그 꼬리 보존 검증', () => {
  // 1) {APIKey1, Secret1, MyTok12, key, api_key} x {from, for, at} (15/15) + 단독 Base64 뒤 from (1/1) => 모두 fail-closed 마스킹
  const failClosedInputs: string[] = [];
  for (const lhs of ['APIKey1', 'Secret1', 'MyTok12', 'key', 'api_key']) {
    for (const word of ['from', 'for', 'at']) {
      failClosedInputs.push(`Authorization: CustomScheme ${lhs}= ${word}`);
    }
  }
  failClosedInputs.push(`Authorization: CustomToken ${SYNTH_BASIC_USER_SECRET} from`);

  for (const raw of failClosedInputs) {
    const p1 = redactSensitive(raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    const p3 = redactSensitive(p2, [], {});
    assert.equal(p1, 'Authorization=[REDACTED]', `[R9-M2] fail-closed 마스킹 필수: ${raw}`);
    assert.equal(p2, p1, `[R9-M2] 2패스 멱등성 불일치: ${raw}`);
    assert.equal(p3, p2, `[R9-M2] 3패스 멱등성 불일치: ${raw}`);
  }

  // 2) 민감 키 이름 + 콤마 메타데이터 / IP 뒤따름: 민감 키 이름이므로 `from` 반드시 마스킹
  const apiKeyComma = 'Authorization: CustomScheme APIKey1= from, status=401';
  const outApiKeyComma = redactSensitive(apiKeyComma, [], {});
  assert.equal(outApiKeyComma, 'Authorization=[REDACTED], status=401');
  assert.equal(redactSensitive(outApiKeyComma, [], {}), outApiKeyComma);

  const apiKeyIp = 'Authorization: CustomScheme APIKey1= from 10.0.0.1';
  const outApiKeyIp = redactSensitive(apiKeyIp, [], {});
  assert.equal(outApiKeyIp, 'Authorization=[REDACTED] 10.0.0.1');
  assert.equal(outApiKeyIp.includes('from'), false);
  assert.equal(redactSensitive(outApiKeyIp, [], {}), outApiKeyIp);

  // 3) 검증된 Base64 패딩 단일 토큰 + 독립 로그 꼬리 보존 (회귀 금지)
  const preservedCases: Array<[string, string]> = [
    [`Authorization: CustomToken ${SYNTH_BASIC_USER_SECRET} from 10.0.0.1`, 'Authorization=[REDACTED] from 10.0.0.1'],
    ['Authorization: CustomToken czpzcmg= from 10.0.0.1', 'Authorization=[REDACTED] from 10.0.0.1'],
    [`Authorization: CustomToken ${SYNTH_BASIC_USER_SECRET} status=401`, 'Authorization=[REDACTED] status=401'],
    ['Authorization: CustomToken YWJjZA== method=GET', 'Authorization=[REDACTED] method=GET'],
  ];
  for (const [raw, expected] of preservedCases) {
    const p1 = redactSensitive(raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    const p3 = redactSensitive(p2, [], {});
    assert.equal(p1, expected, `[R9-M2] 검증된 Base64 로그 꼬리 보존 불일치: ${raw}`);
    assert.equal(p2, p1);
    assert.equal(p3, p2);
  }
});

test('#371-1: JsonDepthCursor가 compact·pretty 멀티라인(LF/CRLF)·중첩 객체/배열·루트 JSON 문자열·이중 직렬화 깊이를 일관되게 판정한다', () => {
  const sampleMsg = 'Authorization: CustomScheme code = "SAMPLE"';

  // 1) compact JSON 객체 vs pretty-printed 멀티라인 JSON 객체(LF/CRLF) vs 루트 JSON 문자열
  const compactObj = JSON.stringify({ msg: sampleMsg });
  const prettyLfObj = JSON.stringify({ msg: sampleMsg }, null, 2);
  const prettyCrlfObj = prettyLfObj.replace(/\n/g, '\r\n');
  const rootJsonStr = JSON.stringify(sampleMsg);
  const rootJsonStrPadded = `  ${rootJsonStr}  \r\n`;

  for (const [label, raw, expectedContainerDepth] of [
    ['compact JSON 객체', compactObj, 1],
    ['pretty LF JSON 객체', prettyLfObj, 1],
    ['pretty CRLF JSON 객체', prettyCrlfObj, 1],
    ['루트 JSON 문자열', rootJsonStr, 0],
    ['앞뒤 공백+CRLF 루트 JSON 문자열', rootJsonStrPadded, 0],
  ] as const) {
    const cursor = new JsonDepthCursor(raw);
    const idx = raw.indexOf('Authorization');
    assert.ok(idx > 0, `[${label}] Authorization 위치 확인`);
    assert.equal(cursor.depthAt(idx), 1, `[${label}] 직렬화 깊이=1 기대`);
    assert.equal(
      cursor.containerDepth,
      expectedContainerDepth,
      `[${label}] 컨테이너 중첩 깊이 기대값 불일치`,
    );
    assert.equal(cursor.depthAt(raw.length), 0, `[${label}] 입력 끝 깊이=0 기대`);
    assert.equal(cursor.containerDepth, 0, `[${label}] 닫힘 후 컨테이너 깊이=0 기대`);
  }

  // 2) 중첩 객체/배열·원시값(음수/지수 숫자·boolean·null)·문자열 내부 {/[}/]/\"/\\/\\n 이스케이프 포함 pretty JSON
  const nestedPretty = JSON.stringify(
    {
      meta: 'brackets { [ } ] and "quotes" and \\backslash\\ and \nnewline',
      metrics: { count: -12.34e+5, active: true, retry: false, note: null },
      outer: {
        items: [
          'first-item',
          `line1\n${sampleMsg}`,
        ],
      },
      after: sampleMsg,
    },
    null,
    2,
  );
  const nestedCursor = new JsonDepthCursor(nestedPretty);
  const firstAuthIdx = nestedPretty.indexOf('Authorization');
  const secondAuthIdx = nestedPretty.indexOf('Authorization', firstAuthIdx + 1);
  assert.ok(firstAuthIdx > 0 && secondAuthIdx > firstAuthIdx);
  assert.equal(nestedCursor.depthAt(firstAuthIdx), 1, '중첩 배열 내부 문자열 직렬화 깊이=1');
  assert.equal(nestedCursor.containerDepth, 3, '중첩 { -> { -> [ 컨테이너 깊이=3');
  assert.equal(nestedCursor.depthAt(secondAuthIdx), 1, '내부 컨테이너 닫힘 후 형제 필드 직렬화 깊이=1');
  assert.equal(nestedCursor.containerDepth, 1, '내부 컨테이너 닫힘 후 외부 컨테이너 깊이=1');
  assert.equal(nestedCursor.depthAt(nestedPretty.length), 0);
  assert.equal(nestedCursor.containerDepth, 0);

  // 값 직전 개행(콜론 뒤 줄바꿈) pretty JSON
  const newlineAfterColon = '{\n  "msg":\n    "Authorization: CustomScheme code = \\"SAMPLE\\""\n}';
  const colonCursor = new JsonDepthCursor(newlineAfterColon);
  assert.equal(colonCursor.depthAt(newlineAfterColon.indexOf('Authorization')), 1);
  assert.equal(colonCursor.containerDepth, 1);

  // 3) 이중 직렬화(compact·pretty 객체·pretty 배열·루트 문자열·중첩 pretty 객체·말미 리터럴 백슬래시)
  const doubleCases: Array<[string, string, number]> = [
    ['이중 직렬화 compact 객체', JSON.stringify(JSON.stringify({ msg: sampleMsg })), 0],
    ['이중 직렬화 pretty 객체', JSON.stringify(JSON.stringify({ msg: sampleMsg }, null, 2)), 0],
    ['이중 직렬화 pretty 배열', JSON.stringify(JSON.stringify([sampleMsg], null, 2)), 0],
    ['이중 직렬화 루트 문자열', JSON.stringify(JSON.stringify(sampleMsg)), 0],
    [
      '중첩 pretty 객체 내 이중 직렬화 pretty 객체',
      JSON.stringify({ outer: { wrapped: JSON.stringify({ msg: sampleMsg }, null, 2) } }, null, 2),
      2,
    ],
    [
      '이중 직렬화 앞 필드 말미 리터럴 백슬래시(\\\\\\") 뒤 msg',
      JSON.stringify({ wrapped: JSON.stringify({ prev: 'trail\\', msg: sampleMsg }) }),
      1,
    ],
  ];
  for (const [label, raw, expectedContainerDepth] of doubleCases) {
    const cursor = new JsonDepthCursor(raw);
    const idx = raw.indexOf('Authorization');
    assert.ok(idx > 0, `[${label}] Authorization 위치 확인`);
    assert.equal(cursor.depthAt(idx), 2, `[${label}] 이중 직렬화 깊이=2 기대`);
    assert.equal(cursor.containerDepth, expectedContainerDepth, `[${label}] 컨테이너 깊이 기대`);
    assert.equal(cursor.depthAt(raw.length), 0);
    assert.equal(cursor.containerDepth, 0);
  }

  // 4) 문자별 증분 조회(백슬래시-따옴표 경계 포함) 및 역방향 호출 일관성 검증
  const incrementalCursor = new JsonDepthCursor(prettyLfObj);
  const directAuthIdx = prettyLfObj.indexOf('Authorization');
  const quoteInsideValIdx = prettyLfObj.indexOf('\\"SAMPLE');
  for (let i = 0; i <= prettyLfObj.length; i += 1) {
    const d = incrementalCursor.depthAt(i);
    if (i === directAuthIdx || i === quoteInsideValIdx || i === quoteInsideValIdx + 1) {
      assert.equal(d, 1, `offset=${i}에서 직렬화 깊이=1 유지`);
    }
  }
  assert.equal(incrementalCursor.depthAt(directAuthIdx), 1, '역방향 재호출 시에도 동일 깊이=1 반환');
  assert.equal(incrementalCursor.depthAt(0), 0, 'offset=0 역방향 재호출 시 깊이=0 반환');
});

test('#371-2: JsonDepthCursor가 평문 선행 미닫힘 " 및 손상된 NDJSON 1행에서 오염·드리프트 없이 즉시 리셋한다', () => {
  // 1) 평문 선행 미닫힘 '"' (중간/0열/닫힌 JSON 뒤) -> depth=0 유지
  const plainCases = [
    'incomplete " context Authorization: CustomScheme code = "SAMPLE"',
    '"unclosed plain text Authorization: CustomScheme code = "SAMPLE"',
    '"prefix" Authorization: CustomScheme code = "SAMPLE"',
    '{"a": 1} note: "unclosed Authorization: CustomScheme code = "SAMPLE"',
    'log {unclosed\nnote: "unclosed Authorization: CustomScheme code = "SAMPLE"',
    '[INFO] server ready\nnote: "unclosed Authorization: CustomScheme code = "SAMPLE"',
  ];
  for (const raw of plainCases) {
    const cursor = new JsonDepthCursor(raw);
    const idx = raw.indexOf('Authorization');
    assert.equal(cursor.depthAt(idx), 0, `평문 케이스 깊이=0 기대: ${raw}`);
    assert.equal(cursor.containerDepth, 0, `평문 케이스 컨테이너 깊이=0 기대: ${raw}`);
  }

  // 2) 단일 직렬화 JSON 내부의 비-JSON '{' / 선두 '"'가 L2로 오판되지 않음 -> depth=1 유지
  const nonL2JsonCases = [
    JSON.stringify({ msg: '{not json: "Authorization: CustomScheme code = "SAMPLE""' }),
    JSON.stringify({ msg: '[null: "Authorization: CustomScheme code = "SAMPLE""' }),
    JSON.stringify({ msg: '"unclosed Authorization: CustomScheme code = "SAMPLE"' }),
    JSON.stringify({ msg: '"quoted" Authorization: CustomScheme code = "SAMPLE"' }),
  ];
  for (const raw of nonL2JsonCases) {
    const cursor = new JsonDepthCursor(raw);
    const idx = raw.indexOf('Authorization');
    assert.equal(cursor.depthAt(idx), 1, `단일 직렬화 JSON 비-L2 문자열 깊이=1 기대: ${raw}`);
  }

  // 3) 손상된 NDJSON 1행 뒤 2행(평문·compact JSON·pretty JSON·루트 JSON 문자열) 드리프트 0 검증
  const brokenNdjsonCases: Array<{
    name: string;
    raw: string;
    expectedDepth: 0 | 1;
    expectedContainerAtAuth: number;
  }> = [
    {
      name: '미닫힘 문자열 NDJSON 1행 뒤 평문 2행',
      raw: '{"bad": "unclosed\nAuthorization: CustomScheme code = "SAMPLE"',
      expectedDepth: 0,
      expectedContainerAtAuth: 0,
    },
    {
      name: '미닫힘 문자열 NDJSON 1행(CRLF) 뒤 정상 JSON 2행',
      raw: '{"bad": "unclosed\r\n{"msg":"Authorization: CustomScheme code = \\"SAMPLE\\""}',
      expectedDepth: 1,
      expectedContainerAtAuth: 1,
    },
    {
      name: '미닫힘 객체(숫자값) NDJSON 1행 뒤 정상 JSON 2행(컨테이너 드리프트 금지)',
      raw: '{"bad": 123\n{"msg":"Authorization: CustomScheme code = \\"SAMPLE\\""}',
      expectedDepth: 1,
      expectedContainerAtAuth: 1,
    },
    {
      name: '미닫힘 객체(숫자값) NDJSON 1행 뒤 평문 2행',
      raw: '{"bad": 123\nnote: "unclosed Authorization: CustomScheme code = "SAMPLE"',
      expectedDepth: 0,
      expectedContainerAtAuth: 0,
    },
    {
      name: '미닫힘 객체(문자열값) NDJSON 1행 뒤 루트 JSON 문자열 2행',
      raw: '{"bad": "ok"\n"Authorization: CustomScheme code = \\"SAMPLE\\""',
      expectedDepth: 1,
      expectedContainerAtAuth: 0,
    },
    {
      name: '미닫힘 객체(후행 콤마) NDJSON 1행 뒤 정상 JSON 2행',
      raw: '{"bad": 1,\n{"msg":"Authorization: CustomScheme code = \\"SAMPLE\\""}',
      expectedDepth: 1,
      expectedContainerAtAuth: 1,
    },
    {
      name: '중첩 pretty 객체 내 미닫힘 문자열 뒤 새 루트 JSON 행',
      raw: '{\n  "a": {\n    "bad": "unclosed\n{"msg":"Authorization: CustomScheme code = \\"SAMPLE\\""}',
      expectedDepth: 1,
      expectedContainerAtAuth: 1,
    },
  ];
  for (const tc of brokenNdjsonCases) {
    const cursor = new JsonDepthCursor(tc.raw);
    const idx = tc.raw.indexOf('Authorization');
    assert.ok(idx >= 0, `[${tc.name}] Authorization 위치 확인`);
    assert.equal(cursor.depthAt(idx), tc.expectedDepth, `[${tc.name}] 기대 직렬화 깊이 불일치`);
    assert.equal(
      cursor.containerDepth,
      tc.expectedContainerAtAuth,
      `[${tc.name}] 컨테이너 깊이 드리프트 금지`,
    );
    assert.equal(cursor.depthAt(tc.raw.length), 0, `[${tc.name}] 종단 깊이=0`);
    assert.equal(cursor.containerDepth, 0, `[${tc.name}] 종단 컨테이너 깊이=0`);
  }
});

test('#371-3: redactSensitive가 compact·pretty·중첩·루트 JSON·이중 직렬화 pretty·NDJSON·혼합 평문 로그 모두에서 시크릿 제거 및 JSON.parse 무결성을 보장한다', () => {
  const secretMsg = `Authorization: CustomScheme code = "SAMPLE" | Bearer ${SYNTH_BEARER_JWT} | Basic ${SYNTH_BASIC_USER_SECRET}`;
  const validJsonPayloads: Array<{ name: string; raw: string; parseDepth: 1 | 2 }> = [
    { name: 'compact 객체', raw: JSON.stringify({ msg: secretMsg, status: 401 }), parseDepth: 1 },
    { name: 'pretty LF 객체', raw: JSON.stringify({ msg: secretMsg, status: 401 }, null, 2), parseDepth: 1 },
    {
      name: 'pretty CRLF 중첩 객체/배열',
      raw: JSON.stringify(
        {
          meta: 'braces { [ } ] \\"escaped\\"',
          nested: { items: [`line1\n${secretMsg}`, "Authorization: CustomScheme code = 'a\\'SAMPLE'"] },
          status: 401,
        },
        null,
        2,
      ).replace(/\n/g, '\r\n'),
      parseDepth: 1,
    },
    { name: '루트 JSON 문자열', raw: JSON.stringify(secretMsg), parseDepth: 1 },
    {
      name: '루트 JSON 문자열(미닫힘 인용·이스케이프 개행·탭 포함)',
      raw: JSON.stringify('line1\nAuthorization: CustomScheme code\t=\t"SAMPLE'),
      parseDepth: 1,
    },
    {
      name: '이중 직렬화 pretty 객체',
      raw: JSON.stringify(
        JSON.stringify({ msg: "Authorization: CustomScheme code = 'a\\'SAMPLE'", other: 'keep_me' }, null, 2),
      ),
      parseDepth: 2,
    },
    {
      name: '이중 직렬화 pretty 배열(탭·이스케이프 작은따옴표)',
      raw: JSON.stringify(
        JSON.stringify(
          [
            "Authorization: CustomScheme code = 'a\\'SAMPLE'",
            'Authorization: CustomScheme code\t=\tSAMPLE',
          ],
          null,
          2,
        ),
      ),
      parseDepth: 2,
    },
    {
      name: '이중 직렬화 루트 문자열',
      raw: JSON.stringify(JSON.stringify('Authorization: CustomScheme code = "SAMPLE"')),
      parseDepth: 2,
    },
    {
      name: '단일 JSON 내 비-JSON {not json + 인용 시크릿',
      raw: JSON.stringify({ msg: '{not json: "Authorization: CustomScheme code = "SAMPLE""', status: 401 }),
      parseDepth: 1,
    },
    {
      name: '단일 JSON 내 선두 미닫힘 " + 인용 시크릿',
      raw: JSON.stringify({ msg: '"unclosed Authorization: CustomScheme code = "SAMPLE"', status: 401 }),
      parseDepth: 1,
    },
  ];

  for (const tc of validJsonPayloads) {
    const p1 = redactSensitive(tc.raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    const p3 = redactSensitive(p2, [], {});
    for (const secret of ['SAMPLE', SYNTH_BEARER_JWT, SYNTH_BASIC_USER_SECRET]) {
      assert.equal(p1.includes(secret), false, `[${tc.name}] 시크릿 누출 금지(${secret}): ${p1}`);
    }
    assert.equal(p2, p1, `[${tc.name}] 2패스 멱등성 불일치`);
    assert.equal(p3, p2, `[${tc.name}] 3패스 멱등성 불일치`);
    assert.doesNotThrow(() => {
      let cur: unknown = p1;
      for (let i = 0; i < tc.parseDepth; i += 1) {
        cur = JSON.parse(cur as string);
      }
      if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
        const rec = cur as Record<string, unknown>;
        if ('status' in rec) assert.equal(rec.status, 401);
        if ('other' in rec) assert.equal(rec.other, 'keep_me');
      }
    }, `[${tc.name}] ${tc.parseDepth}회 JSON.parse 무결성 실패: ${p1}`);
  }

  // 혼합 평문·손상 NDJSON·정상 NDJSON·루트 JSON 문자열 멀티라인 스트림 검증
  const mixedStream = [
    '{"bad": "unclosed',
    '{"msg":"Authorization: CustomScheme code = \\"SAMPLE\\"","other":"keep_1"}',
    '{"bad": 123',
    '"Authorization: CustomScheme code = \\"SAMPLE\\""',
    '"unclosed plain text Authorization: CustomScheme code = "SAMPLE"',
    '{"a": 1} note: "unclosed Authorization: CustomScheme code = "SAMPLE"',
    `{"ok":true}\r`,
    `Digest response="SAMPLE", status=401`,
  ].join('\n');

  const outStream = redactSensitive(mixedStream, [], {});
  assert.equal(outStream.includes('SAMPLE'), false, `혼합 스트림 SAMPLE 누출 금지: ${outStream}`);
  assert.equal(redactSensitive(outStream, [], {}), outStream, '혼합 스트림 2패스 멱등성');
  const lines = outStream.split('\n');
  assert.equal((JSON.parse(lines[1]!) as { other: string }).other, 'keep_1');
  assert.equal(JSON.parse(lines[3]!), 'Authorization=[REDACTED]');
  assert.ok(lines[7]!.includes('status=401'));
});

test('#371-4 (R2 Major 1): 선행 행 말미 {/[ 및 손상 NDJSON 미닫힘 컨테이너 뒤 미닫힘 평문 " 인용 시크릿 Fail-Open 차단 및 절단 JSON 무회귀 검증', () => {
  const major1Cases: Array<{
    name: string;
    raw: string;
    anchor: string;
    forbidden: string[];
    preserved?: string[];
  }> = [
    {
      name: '평문 행 말미 { 뒤 미닫힘 " + CustomScheme 인용 시크릿',
      raw: '2026-12-08 INFO handler start {\n"unclosed plain text Authorization: CustomScheme code = "SAMPLE"',
      anchor: 'Authorization',
      forbidden: ['SAMPLE'],
    },
    {
      name: '평문 행 말미 [ 뒤 미닫힘 " + Bearer 인용 JWT',
      raw: `2026-12-08 WARN dump items [\n"unclosed plain text Bearer "${SYNTH_BEARER_JWT}"`,
      anchor: 'Bearer',
      forbidden: [SYNTH_BEARER_JWT],
    },
    {
      name: '손상 NDJSON {"bad":\\n 뒤 미닫힘 " + Bearer 인용 JWT',
      raw: `{"bad":\n"unclosed plain text Bearer "${SYNTH_BEARER_JWT}"`,
      anchor: 'Bearer',
      forbidden: [SYNTH_BEARER_JWT],
    },
    {
      name: '손상 NDJSON {"bad": 1,\\n 뒤 미닫힘 " + Basic 인용 Base64',
      raw: `{"bad": 1,\n"unclosed plain text Basic "${SYNTH_BASIC_USER_SECRET}"`,
      anchor: 'Basic',
      forbidden: [SYNTH_BASIC_USER_SECRET],
    },
    {
      name: '손상 NDJSON [1,\\n 뒤 미닫힘 " + Digest 인용 response 및 status=401 보존',
      raw: '[1,\n"unclosed plain text Digest response="SAMPLE", status=401',
      anchor: 'Digest',
      forbidden: ['SAMPLE'],
      preserved: ['status=401'],
    },
    {
      name: '단일행 손상 컨테이너 {"bad": "unclosed ... "SAMPLE" Fail-Open 차단',
      raw: '{"bad": "unclosed plain text Authorization: CustomScheme code = "SAMPLE"',
      anchor: 'Authorization',
      forbidden: ['SAMPLE'],
    },
    {
      name: 'CRLF 평문 행 말미 { 뒤 미닫힘 " + Bearer 인용 JWT',
      raw: `2026-12-08 INFO start {\r\n"unclosed plain text Bearer "${SYNTH_BEARER_JWT}"`,
      anchor: 'Bearer',
      forbidden: [SYNTH_BEARER_JWT],
    },
  ];

  for (const tc of major1Cases) {
    const cursor = new JsonDepthCursor(tc.raw);
    const idx = tc.raw.indexOf(tc.anchor);
    assert.ok(idx > 0, `[${tc.name}] 앵커(${tc.anchor}) 위치 확인`);
    assert.equal(cursor.depthAt(idx), 0, `[${tc.name}] 평문 미닫힘 "은 depth=0이어야 한다`);
    assert.equal(cursor.containerDepth, 0, `[${tc.name}] 컨테이너 스택 리셋(0) 확인`);

    const p1 = redactSensitive(tc.raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    const p3 = redactSensitive(p2, [], {});
    for (const secret of tc.forbidden) {
      assert.equal(p1.includes(secret), false, `[${tc.name}] 시크릿 평문 유출 금지(${secret}): ${p1}`);
    }
    for (const keep of tc.preserved ?? []) {
      assert.ok(p1.includes(keep), `[${tc.name}] 비민감 문맥 보존(${keep}): ${p1}`);
    }
    assert.equal(p2, p1, `[${tc.name}] 2패스 멱등성 불일치`);
    assert.equal(p3, p2, `[${tc.name}] 3패스 멱등성 불일치`);
  }

  // 손상 NDJSON {"bad":\n 뒤 유효 루트 JSON 문자열 + 3행 평문 복구 검증
  const brokenThenRootThenPlain =
    '{"bad":\n"Authorization: CustomScheme code = \\"SAMPLE\\""\nAuthorization: Bearer "SAMPLE2"';
  const bCursor = new JsonDepthCursor(brokenThenRootThenPlain);
  const firstAuth = brokenThenRootThenPlain.indexOf('Authorization');
  const secondAuth = brokenThenRootThenPlain.indexOf('Authorization', firstAuth + 1);
  assert.equal(bCursor.depthAt(firstAuth), 1, '2행 유효 루트 JSON 문자열은 depth=1 유지');
  assert.equal(bCursor.containerDepth, 0, '손상 1행 컨테이너 리셋 후 루트 컨텍스트(0)');
  assert.equal(bCursor.depthAt(secondAuth), 0, '3행 평문은 depth=0 복구');
  const outBtp = redactSensitive(brokenThenRootThenPlain, [], {});
  assert.equal(outBtp.includes('SAMPLE'), false);
  assert.equal(JSON.parse(outBtp.split('\n')[1]!), 'Authorization=[REDACTED]');

  // 정상 pretty-printed 멀티라인 JSON 및 길이 상한 절단 JSON 무회귀 검증
  // 1차 슬랙 윈도우(maxLength 256 + slack 1,024 = 1,280자)를 확실히 초과하도록 패딩을 1,500자 이상으로 고정한다(#371 R3 Nit 1).
  for (const raw of [
    JSON.stringify({ msg: `prefix Authorization: CustomScheme code = "SAMPLE" ${'z'.repeat(1500)}` }),
    JSON.stringify({ msg: `prefix Authorization: CustomScheme code = "SAMPLE" ${'z'.repeat(1500)}` }, null, 2),
    JSON.stringify({ msg: `prefix Bearer "${SYNTH_BEARER_JWT}" ${'z'.repeat(1500)}` }, null, 2),
  ]) {
    assert.ok(raw.length > 256 + 1024, `1차 슬랙 윈도우(1,280자) 초과 확인: len=${raw.length}`);
    const truncated = raw.slice(0, 256);
    const tCursor = new JsonDepthCursor(truncated);
    const anchorIdx = truncated.includes('Authorization')
      ? truncated.indexOf('Authorization')
      : truncated.indexOf('Bearer');
    assert.equal(tCursor.depthAt(anchorIdx), 1, 'EOF 절단 유효 JSON은 depth=1 유지');
    const out = redactSensitive(raw, [], {}, 256);
    assert.equal(out.includes('SAMPLE'), false, `절단 JSON SAMPLE 누출 금지: ${out}`);
    assert.equal(out.includes(SYNTH_BEARER_JWT), false, `절단 JSON JWT 누출 금지: ${out}`);
  }
});

test('#371-5 (R2 Major 2): 길이 상한 윈도우 절단에 걸린 이중 직렬화 루트·래핑 JSON 문자열에서 depth=2 유지 및 시크릿 누출 0건 검증', () => {
  // 1) 기본 길이 상한(8,192 + slack 1,024 = 9,216) 초과 유효 이중 직렬화 루트 JSON 문자열
  const longPayloads: Array<{ name: string; inner: string; forbidden: string[] }> = [
    {
      name: '기본 상한 초과 이중 루트 Bearer\\t<JWT>',
      inner: `${'x'.repeat(7500)} Bearer\t${SYNTH_BEARER_JWT} ${'y'.repeat(3000)}`,
      forbidden: [SYNTH_BEARER_JWT],
    },
    {
      name: '기본 상한 초과 이중 루트 Basic\\t<Base64>',
      inner: `${'x'.repeat(7500)} Basic\t${SYNTH_BASIC_USER_SECRET} ${'y'.repeat(3000)}`,
      forbidden: [SYNTH_BASIC_USER_SECRET],
    },
    {
      name: '기본 상한 초과 이중 루트 CustomScheme code\\t=\\tSAMPLE',
      inner: `${'x'.repeat(7500)} Authorization: CustomScheme code\t=\tSAMPLE ${'y'.repeat(3000)}`,
      forbidden: ['SAMPLE'],
    },
    {
      name: "기본 상한 초과 이중 루트 CustomScheme 'a\\'SAMPLE'",
      inner: `${'x'.repeat(7500)} Authorization: CustomScheme code = 'a\\'SAMPLE' ${'y'.repeat(3000)}`,
      forbidden: ['SAMPLE'],
    },
  ];
  for (const tc of longPayloads) {
    const raw = JSON.stringify(JSON.stringify(tc.inner));
    const out = redactSensitive(raw, [], {});
    for (const secret of tc.forbidden) {
      assert.equal(out.includes(secret), false, `[${tc.name}] 시크릿 유출 금지(${secret}): ${out.slice(-200)}`);
    }
    assert.ok(out.includes('[REDACTED]'), `[${tc.name}] 마스킹 표식 포함 필수`);
    assert.equal(redactSensitive(out, [], {}), out, `[${tc.name}] 2패스 멱등성`);
  }

  // 2) 소형 maxLength=256 절단: 이중 직렬화 루트 문자열 & 이중 직렬화 래핑 객체(pretty)
  // 모든 케이스가 1차 슬랙 윈도우(256 + 1,024 = 1,280자)를 초과해 실제 윈도우 절단 경로를 타도록 1,500자 패딩을 사용한다(#371 R3 Nit 1).
  const smallMaxPayloads: Array<{ name: string; raw: string; forbidden: string[] }> = [
    {
      name: 'maxLength=256 이중 루트 Bearer\\t<JWT>',
      raw: JSON.stringify(JSON.stringify(`prefix Bearer\t${SYNTH_BEARER_JWT} ${'z'.repeat(1500)}`)),
      forbidden: [SYNTH_BEARER_JWT],
    },
    {
      name: 'maxLength=256 이중 루트 Basic\\t<Base64>',
      raw: JSON.stringify(JSON.stringify(`prefix Basic\t${SYNTH_BASIC_USER_SECRET} ${'z'.repeat(1500)}`)),
      forbidden: [SYNTH_BASIC_USER_SECRET],
    },
    {
      name: "maxLength=256 이중 루트 CustomScheme 'a\\'SAMPLE'",
      raw: JSON.stringify(JSON.stringify(`prefix Authorization: CustomScheme code = 'a\\'SAMPLE' ${'z'.repeat(1500)}`)),
      forbidden: ['SAMPLE'],
    },
    {
      name: 'maxLength=256 pretty 래핑 이중 루트 문자열',
      raw: JSON.stringify(
        { wrapped: JSON.stringify(`prefix Bearer\t${SYNTH_BEARER_JWT} ${'z'.repeat(1500)}`) },
        null,
        2,
      ),
      forbidden: [SYNTH_BEARER_JWT],
    },
  ];
  for (const tc of smallMaxPayloads) {
    assert.ok(tc.raw.length > 256 + 1024, `[${tc.name}] 1차 슬랙 윈도우(1,280자) 초과 확인: len=${tc.raw.length}`);
    const out = redactSensitive(tc.raw, [], {}, 256);
    for (const secret of tc.forbidden) {
      assert.equal(out.includes(secret), false, `[${tc.name}] 시크릿 유출 금지(${secret}): ${out}`);
    }
    assert.ok(out.includes('[REDACTED]'), `[${tc.name}] 마스킹 표식 포함 필수`);
  }

  // 3) JsonDepthCursor 직접 단위 검증: 순수 EOF 절단(본문·말미 '\'·L2 닫힘 직후) = depth 2, 비-L2 단일 문자열 = depth 1 유지
  const fullDoubleRoot = JSON.stringify(JSON.stringify(`prefix Bearer\t${SYNTH_BEARER_JWT} tail`));
  for (const sliceEnd of [fullDoubleRoot.length - 1, fullDoubleRoot.indexOf('tail')]) {
    const sliced = fullDoubleRoot.slice(0, sliceEnd);
    const c = new JsonDepthCursor(sliced);
    assert.equal(c.depthAt(sliced.indexOf('Bearer')), 2, `EOF 절단(len=${sliceEnd}) 이중 루트 depth=2 유지`);
  }
  const truncatedSingleQuoteWithTab = JSON.stringify({
    msg: `"unclosed Bearer\t${SYNTH_BEARER_JWT} ${'z'.repeat(1200)}`,
  }).slice(0, 256);
  const sCursor = new JsonDepthCursor(truncatedSingleQuoteWithTab);
  assert.equal(
    sCursor.depthAt(truncatedSingleQuoteWithTab.indexOf('Bearer')),
    1,
    '원시 L1 탭(\\t) 포함 선두 " 단일 JSON 절단 문자열은 depth=1 유지(L2 오진입 차단)',
  );
  const outTruncSingle = redactSensitive(
    JSON.stringify({ msg: `"unclosed Bearer\t${SYNTH_BEARER_JWT} ${'z'.repeat(1200)}` }),
    [],
    {},
    256,
  );
  assert.equal(outTruncSingle.includes(SYNTH_BEARER_JWT), false);
});

test('#371-6 (R2 Minor 1): 단일 JSON 내부 ["Bearer\\t<JWT>"] 홀수 백슬래시 제어문자 복구·마스킹 및 이중 직렬화 리터럴 \\\\t 비오탐 검증', () => {
  // 1) 단일 직렬화 JSON 내 L2 모양 문자열 + 원시 탭(\t) -> 시크릿 누출 0건 + JSON.parse 무결성
  const minor1Payloads = [
    JSON.stringify({ msg: `["Bearer\t${SYNTH_BEARER_JWT}"]` }),
    JSON.stringify({ msg: `{"k":"Bearer\t${SYNTH_BEARER_JWT}"}` }),
    JSON.stringify({ msg: `["prefix\tBearer\t${SYNTH_BEARER_JWT}"]` }),
    JSON.stringify({ msg: `["Basic\t${SYNTH_BASIC_USER_SECRET}"]` }),
    JSON.stringify({ msg: '["Authorization: CustomScheme code\t=\tSAMPLE"]' }),
    JSON.stringify({ msg: '["Digest\tusername=\\"alice\\",\tresponse=\\"SAMPLE\\""]' }),
  ];

  for (const raw of minor1Payloads) {
    const p1 = redactSensitive(raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    const p3 = redactSensitive(p2, [], {});
    for (const secret of [SYNTH_BEARER_JWT, SYNTH_BASIC_USER_SECRET, 'SAMPLE']) {
      assert.equal(p1.includes(secret), false, `[Minor 1] 시크릿 누출 금지(${secret}): ${p1}`);
    }
    assert.ok(p1.includes('[REDACTED]'), `[Minor 1] 마스킹 표식 포함 필수: ${p1}`);
    assert.equal(p2, p1, `[Minor 1] 2패스 멱등성 불일치: ${raw}`);
    assert.equal(p3, p2, `[Minor 1] 3패스 멱등성 불일치: ${raw}`);
    assert.doesNotThrow(() => JSON.parse(p1), `[Minor 1] JSON.parse 무결성 실패: ${p1}`);
  }

  // 2) JsonDepthCursor가 홀수 백슬래시 \t 이후 즉시 depth=1로 복구함을 직접 검증
  const afterTab = JSON.stringify({ msg: `["prefix\tBearer\t${SYNTH_BEARER_JWT}"]` });
  const tabCursor = new JsonDepthCursor(afterTab);
  assert.equal(tabCursor.depthAt(afterTab.indexOf('Bearer')), 1, '홀수 백슬래시 \\t 이후 depth=1 복구');

  // 3) 유효 이중 직렬화 JSON 내부 리터럴 \t(4개 백슬래시 \\\\t)은 공백으로 오탐 소비하지 않는다
  const literalTabDouble = JSON.stringify(JSON.stringify({ msg: 'Bearer\\tLiteralNotAToken' }));
  assert.equal(
    redactSensitive(literalTabDouble, [], {}),
    literalTabDouble,
    '이중 직렬화 리터럴 \\\\t 비오탐 유지',
  );
});

test('#371-7 (R3 Minor 1): 절단 선두 " 단일 JSON 문자열의 비-L2 백슬래시 시퀀스 거부 및 정상 L2 이스케이프·EOF 경계 무회귀 검증', () => {
  // 1) 4중 교집합 경계(9,216자 초과 절단 + 선두 '"' 단일 JSON + '\\'' 아포스트로피 이스케이프 단일따옴표 자격증명):
  //    L2 오진입을 차단하고 depth=1로 유지해 꼬리 시크릿('SAMPLE') 유출이 0건이어야 한다.
  const fourWayCases: Array<{ name: string; raw: string; anchor: string; maxLength?: number }> = [
    {
      name: "기본 상한 초과 절단 선두 \" 단일 JSON Digest username='O\\'Brien', response='SAMPLE'",
      raw: JSON.stringify({
        msg: `"unclosed ${'x'.repeat(7500)} Digest username='O\\'Brien', response='SAMPLE' ${'z'.repeat(3000)}`,
      }),
      anchor: 'Digest',
    },
    {
      name: "기본 상한 초과 절단 선두 \" 단일 JSON CustomScheme code = 'a\\'SAMPLE'",
      raw: JSON.stringify({
        msg: `"unclosed ${'x'.repeat(7500)} Authorization: CustomScheme code = 'a\\'SAMPLE' ${'z'.repeat(3000)}`,
      }),
      anchor: 'Authorization',
    },
    {
      name: "maxLength=256 절단 선두 \" 단일 JSON Digest username='O\\'Brien', response='SAMPLE'",
      raw: JSON.stringify({
        msg: `"unclosed Digest username='O\\'Brien', response='SAMPLE' ${'z'.repeat(1500)}`,
      }),
      anchor: 'Digest',
      maxLength: 256,
    },
  ];

  for (const tc of fourWayCases) {
    const windowLimit = (tc.maxLength ?? 8192) + 1024;
    assert.ok(tc.raw.length > windowLimit, `[${tc.name}] 1차 슬랙 윈도우(${windowLimit}자) 초과 확인`);
    const sliced = tc.raw.slice(0, windowLimit);
    const cursor = new JsonDepthCursor(sliced);
    const anchorIdx = sliced.indexOf(tc.anchor);
    assert.ok(anchorIdx > 0, `[${tc.name}] 앵커(${tc.anchor}) 존재 확인`);
    assert.equal(cursor.depthAt(anchorIdx), 1, `[${tc.name}] 비-L2 \\\\' 포함 절단 단일 JSON은 depth=1 유지`);

    const p1 = tc.maxLength !== undefined ? redactSensitive(tc.raw, [], {}, tc.maxLength) : redactSensitive(tc.raw, [], {});
    const p2 = tc.maxLength !== undefined ? redactSensitive(p1, [], {}, tc.maxLength) : redactSensitive(p1, [], {});
    const p3 = tc.maxLength !== undefined ? redactSensitive(p2, [], {}, tc.maxLength) : redactSensitive(p2, [], {});
    assert.equal(p1.includes('SAMPLE'), false, `[${tc.name}] 꼬리 시크릿 SAMPLE 유출 금지: ${p1.slice(-240)}`);
    assert.ok(p1.includes('[REDACTED]'), `[${tc.name}] 마스킹 표식 포함 필수`);
    assert.equal(p2, p1, `[${tc.name}] 2패스 멱등성`);
    assert.equal(p3, p2, `[${tc.name}] 3패스 멱등성`);
  }

  // 2) 기타 비-L2 백슬래시 시퀀스(홀수 백슬래시 \b/\f/\u0001 및 비-16진 \\u 경로 C:\\users)는 L2 오진입 거부(depth=1)
  const nonL2Escapes: Array<{ name: string; raw: string }> = [
    {
      name: '단일 JSON 원시 \\b (bs=1)',
      raw: JSON.stringify({ msg: `"unclosed \b Digest username='O\\'Brien', response='SAMPLE' ${'z'.repeat(1500)}` }),
    },
    {
      name: '단일 JSON 원시 \\f (bs=1)',
      raw: JSON.stringify({ msg: `"unclosed \f Bearer ${SYNTH_BEARER_JWT} ${'z'.repeat(1500)}` }),
    },
    {
      name: '단일 JSON 원시 \\u0001 (bs=1)',
      raw: JSON.stringify({ msg: `"unclosed \u0001 Bearer ${SYNTH_BEARER_JWT} ${'z'.repeat(1500)}` }),
    },
    {
      name: '단일 JSON 비-16진 C:\\users (bs=2, after=u + non-hex)',
      raw: JSON.stringify({ msg: `"unclosed C:\\users Bearer ${SYNTH_BEARER_JWT} ${'z'.repeat(1500)}` }),
    },
  ];
  for (const tc of nonL2Escapes) {
    const sliced = tc.raw.slice(0, 1280);
    const cursor = new JsonDepthCursor(sliced);
    const anchorIdx = sliced.includes('Digest') ? sliced.indexOf('Digest') : sliced.indexOf('Bearer');
    assert.equal(cursor.depthAt(anchorIdx), 1, `[${tc.name}] L2 오진입 차단(depth=1)`);
    const out = redactSensitive(tc.raw, [], {}, 256);
    assert.equal(out.includes('SAMPLE'), false, `[${tc.name}] SAMPLE 유출 금지`);
    assert.equal(out.includes(SYNTH_BEARER_JWT), false, `[${tc.name}] JWT 유출 금지`);
  }

  // 3) 정상 이중 직렬화 JSON(depth=2)의 모든 RFC 8259 이스케이프(\\\\\\', \\\\, \\\", \\/, \\b, \\f, \\n, \\r, \\t, \\uXXXX) 및
  //    절단 EOF 경계(\\u, \\u0, \\u00, \\u001, \\) 무회귀 검증
  const validL2Cases: Array<{ name: string; raw: string; forbidden: string[] }> = [
    {
      name: "정상 L2 \\\\\\\\' (bs=4) + CustomScheme 절단",
      raw: JSON.stringify(
        JSON.stringify(`${'x'.repeat(7500)} Authorization: CustomScheme code = 'a\\'SAMPLE' ${'z'.repeat(3000)}`),
      ),
      forbidden: ['SAMPLE'],
    },
    {
      name: '정상 L2 \\\\b\\\\f\\\\n\\\\r\\\\t + \\\\\\" + \\\\\\\\ + Bearer\\t<JWT> 절단',
      raw: JSON.stringify(
        JSON.stringify(
          `${'x'.repeat(7500)} \b\f\n\r\t "quoted" C:\\temp\\track Bearer\t${SYNTH_BEARER_JWT} ${'z'.repeat(3000)}`,
        ),
      ),
      forbidden: [SYNTH_BEARER_JWT],
    },
    {
      name: '정상 L2 \\\\uXXXX (bs=2 + 4HEX) + Bearer\\t<JWT> 절단',
      raw: JSON.stringify(
        JSON.stringify(`${'x'.repeat(7500)} \u0001\u001f Bearer\t${SYNTH_BEARER_JWT} ${'z'.repeat(3000)}`),
      ),
      forbidden: [SYNTH_BEARER_JWT],
    },
    {
      name: '정상 L2 RFC 8259 \\\\/ (bs=2, after=/) + Bearer\\t<JWT> 절단',
      raw: JSON.stringify(`"${'x'.repeat(7500)} a\\/b Bearer\\t${SYNTH_BEARER_JWT} ${'z'.repeat(3000)}"`),
      forbidden: [SYNTH_BEARER_JWT],
    },
  ];

  for (const tc of validL2Cases) {
    assert.ok(tc.raw.length > 9216, `[${tc.name}] 기본 상한(9,216자) 초과 확인`);
    const sliced = tc.raw.slice(0, 9216);
    const cursor = new JsonDepthCursor(sliced);
    const anchorIdx = sliced.includes('Authorization')
      ? sliced.indexOf('Authorization')
      : sliced.indexOf('Bearer');
    assert.equal(cursor.depthAt(anchorIdx), 2, `[${tc.name}] 절단 정상 L2 문자열은 depth=2 유지`);

    const out = redactSensitive(tc.raw, [], {});
    for (const secret of tc.forbidden) {
      assert.equal(out.includes(secret), false, `[${tc.name}] 시크릿 유출 금지(${secret}): ${out.slice(-240)}`);
    }
    assert.ok(out.includes('[REDACTED]'), `[${tc.name}] 마스킹 표식 포함 필수`);
    assert.equal(redactSensitive(out, [], {}), out, `[${tc.name}] 2패스 멱등성`);
  }

  // 4) \\uXXXX 중간 절단 EOF 경계(\\, \\\\, \\\\u, \\\\u0, \\\\u00, \\\\u001)에서도 depth=2 유지
  const unicodeDouble = JSON.stringify(JSON.stringify(`prefix Bearer\t${SYNTH_BEARER_JWT} tail\u001f`));
  const uEscapeStart = unicodeDouble.indexOf('\\\\u001f');
  assert.ok(uEscapeStart > 0, '이중 직렬화 \\\\u001f 시퀀스 위치 확인');
  for (let delta = 1; delta <= 7; delta += 1) {
    const partial = unicodeDouble.slice(0, uEscapeStart + delta);
    const c = new JsonDepthCursor(partial);
    assert.equal(
      c.depthAt(partial.indexOf('Bearer')),
      2,
      `\\\\u001f 중간 절단(delta=${delta}, tail=${JSON.stringify(partial.slice(uEscapeStart))}) depth=2 유지`,
    );
  }
});

test('#371-8 (R4 Major 1): L1 내부 컨테이너 문맥의 L2 진입 대칭 검증 및 인용 자격증명 Fail-Open 차단·정상 L2 무회귀 검증', () => {
  const S = 'SAMPLE';
  // 1) 감사 보고서 필수 재현 3종 + compact·배열·루트 문자열·CRLF·대칭 엣지 케이스(: 공백, [\"..., 중첩 키/값, 콤마/작은따옴표 위장)
  const nonL2ContainerCases: Array<{
    name: string;
    raw: string;
    anchor: string;
    forbidden: string[];
    parseRootJson?: boolean;
  }> = [
    {
      name: '재현 1 (pretty): 객체 msg 내 비이스케이프 인용 Bearer',
      raw: JSON.stringify({ msg: `{"a":"Authorization: Bearer "${S}""}`, n: 1 }, null, 2),
      anchor: 'Authorization',
      forbidden: [S],
      parseRootJson: true,
    },
    {
      name: '재현 2 (pretty): 객체 msg 내 비이스케이프 인용 Digest username/response',
      raw: JSON.stringify({ msg: `{"a":"Authorization: Digest username="u", response="${S}""}`, n: 1 }, null, 2),
      anchor: 'Authorization',
      forbidden: [S, '"u"'],
      parseRootJson: true,
    },
    {
      name: '재현 3 (루트 문자열 + key=): headers={"x":"Authorization: Bearer "SAMPLE""}',
      raw: JSON.stringify(`headers={"x":"Authorization: Bearer "${S}""}`),
      anchor: 'Authorization',
      forbidden: [S],
      parseRootJson: true,
    },
    {
      name: '재현 1 compact 변형',
      raw: JSON.stringify({ msg: `{"a":"Authorization: Bearer "${S}""}`, n: 1 }),
      anchor: 'Authorization',
      forbidden: [S],
      parseRootJson: true,
    },
    {
      name: '재현 2 compact 변형',
      raw: JSON.stringify({ msg: `{"a":"Authorization: Digest username="u", response="${S}""}`, n: 1 }),
      anchor: 'Authorization',
      forbidden: [S],
      parseRootJson: true,
    },
    {
      name: '루트 JSON 문자열 직접 래핑',
      raw: JSON.stringify(`{"a":"Authorization: Bearer "${S}""}`),
      anchor: 'Authorization',
      forbidden: [S],
      parseRootJson: true,
    },
    {
      name: '배열 래핑 pretty + 콜론 뒤 공백(: )',
      raw: JSON.stringify([`{"a": "Authorization: Bearer "${S}""}`], null, 2),
      anchor: 'Authorization',
      forbidden: [S],
      parseRootJson: true,
    },
    {
      name: 'CRLF pretty + [\\"... 배열 모양 L1 문자열',
      raw: JSON.stringify({ msg: `["Authorization: Bearer "${SYNTH_BEARER_JWT}""]` }, null, 2).replace(/\n/g, '\r\n'),
      anchor: 'Authorization',
      forbidden: [SYNTH_BEARER_JWT],
      parseRootJson: true,
    },
    {
      name: 'L2 키 위치 비이스케이프 인용 Bearer',
      raw: JSON.stringify({ msg: `{"Authorization: Bearer "${S}"": 1}` }, null, 2),
      anchor: 'Authorization',
      forbidden: [S],
      parseRootJson: true,
    },
    {
      name: '중첩 객체/배열 모양 L1 문자열 내 CustomScheme 인용 시크릿',
      raw: JSON.stringify(
        { msg: `{"outer":{"inner":["ok", "Authorization: CustomScheme code = "${S}""]}}` },
        null,
        2,
      ),
      anchor: 'Authorization',
      forbidden: [S],
      parseRootJson: true,
    },
    {
      name: '객체 값 내 콤마(,) 경계 위장 Digest realm=", something", response 인용 시크릿',
      raw: JSON.stringify({ msg: `{"a":"Authorization: Digest realm=", something", response="${S}""}` }, null, 2),
      anchor: 'Authorization',
      forbidden: [S],
      parseRootJson: true,
    },
    {
      name: '배열 원소 내 콤마(,) + t 시작 단어(", token") 위장 Digest 인용 시크릿',
      raw: JSON.stringify({ msg: `["Authorization: Digest realm=", token", response="${S}""]` }, null, 2),
      anchor: 'Authorization',
      forbidden: [S],
      parseRootJson: true,
    },
    {
      name: '미닫힘 L2 모양 + 리터럴 백슬래시 작은따옴표(\\\\\') 뒤 후속 시크릿',
      raw: JSON.stringify({ msg: `{"a":"Authorization: CustomScheme code = 'a\\\\', token='${S}'` }, null, 2),
      anchor: 'Authorization',
      forbidden: [S],
      parseRootJson: true,
    },
    {
      name: '자유 텍스트 Basic 인용 Base64 (L1 내 객체 모양)',
      raw: JSON.stringify({ msg: `{"a":"Basic "${SYNTH_BASIC_USER_SECRET}""}` }, null, 2),
      anchor: 'Basic',
      forbidden: [SYNTH_BASIC_USER_SECRET],
      parseRootJson: true,
    },
  ];

  for (const tc of nonL2ContainerCases) {
    const cursor = new JsonDepthCursor(tc.raw);
    const idx = tc.raw.indexOf(tc.anchor);
    assert.ok(idx > 0, `[${tc.name}] 앵커(${tc.anchor}) 위치 확인`);
    assert.equal(cursor.depthAt(idx), 1, `[${tc.name}] 비-L2 컨테이너 문자열은 depth=1이어야 한다`);

    const p1 = redactSensitive(tc.raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    const p3 = redactSensitive(p2, [], {});
    for (const secret of tc.forbidden) {
      assert.equal(p1.includes(secret), false, `[${tc.name}] 시크릿 누출 금지(${secret}): ${p1}`);
    }
    assert.ok(p1.includes('[REDACTED]'), `[${tc.name}] 마스킹 표식 포함 필수: ${p1}`);
    assert.equal(p2, p1, `[${tc.name}] 2패스 멱등성 불일치`);
    assert.equal(p3, p2, `[${tc.name}] 3패스 멱등성 불일치`);
    if (tc.parseRootJson) {
      assert.doesNotThrow(() => JSON.parse(p1), `[${tc.name}] 바깥 JSON.parse 무결성 실패: ${p1}`);
    }
  }

  // 2) 정상 이중 직렬화(L2, depth=2) 대칭 케이스(내부 \\\" 인용, 중첩 객체/배열/원시값, headers= 접두, 프리뷰/EOF 절단) 무회귀
  const validL2ContainerCases: Array<{
    name: string;
    raw: string;
    anchor: string;
    forbidden: string[];
    doubleParse?: boolean;
  }> = [
    {
      name: 'pretty 바깥 + pretty 안쪽 이중 직렬화 인용 Bearer(\\\\\\"SAMPLE\\\\\\")',
      raw: JSON.stringify(
        { msg: JSON.stringify({ a: `Authorization: Bearer "${S}"` }, null, 2), n: 1 },
        null,
        2,
      ),
      anchor: 'Authorization',
      forbidden: [S],
      doubleParse: true,
    },
    {
      name: '중첩 L2 객체/배열 + boolean/null/숫자 + Digest \\\\\\" 인용',
      raw: JSON.stringify(
        {
          msg: JSON.stringify({
            meta: { ok: true, off: false, empty: null, count: -42.5 },
            items: [`Authorization: Digest username="u", response="${S}"`],
          }),
        },
        null,
        2,
      ),
      anchor: 'Authorization',
      forbidden: [S],
      doubleParse: true,
    },
    {
      name: '루트 JSON 문자열 내 headers= + 정상 이중 직렬화 객체',
      raw: JSON.stringify(`headers=${JSON.stringify({ x: `Authorization: Bearer "${S}"` })}`),
      anchor: 'Authorization',
      forbidden: [S],
    },
    {
      name: '내부 JSON 슬라이스 프리뷰 절단(L1 닫는 " 직전 L2 닫는 \\")',
      raw: JSON.stringify({
        preview: JSON.stringify({ a: `Bearer\t${SYNTH_BEARER_JWT}` }).slice(0, -1),
      }),
      anchor: 'Bearer',
      forbidden: [SYNTH_BEARER_JWT],
    },
  ];

  for (const tc of validL2ContainerCases) {
    const cursor = new JsonDepthCursor(tc.raw);
    const idx = tc.raw.indexOf(tc.anchor);
    assert.ok(idx > 0, `[${tc.name}] 앵커 위치 확인`);
    assert.equal(cursor.depthAt(idx), 2, `[${tc.name}] 정상 L2 컨테이너 문자열은 depth=2 유지`);

    const p1 = redactSensitive(tc.raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    for (const secret of tc.forbidden) {
      assert.equal(p1.includes(secret), false, `[${tc.name}] 시크릿 누출 금지(${secret}): ${p1}`);
    }
    assert.equal(p2, p1, `[${tc.name}] 2패스 멱등성 불일치`);
    assert.doesNotThrow(() => {
      const outer = JSON.parse(p1) as unknown;
      if (tc.doubleParse && outer && typeof outer === 'object' && 'msg' in outer) {
        JSON.parse((outer as { msg: string }).msg);
      }
    }, `[${tc.name}] JSON.parse 무결성 실패: ${p1}`);
  }

  // 슬랙 윈도우(maxLength=256 -> 1,280자) 초과 절단된 중첩 L2 컨테이너 문자열 depth=2 유지
  const truncatedL2ContainerRaw = JSON.stringify(
    { msg: JSON.stringify({ a: `prefix Bearer\t${SYNTH_BEARER_JWT} ${'z'.repeat(1500)}` }) },
    null,
    2,
  );
  assert.ok(truncatedL2ContainerRaw.length > 256 + 1024);
  const slicedL2 = truncatedL2ContainerRaw.slice(0, 256);
  assert.equal(new JsonDepthCursor(slicedL2).depthAt(slicedL2.indexOf('Bearer')), 2);
  const outTruncL2 = redactSensitive(truncatedL2ContainerRaw, [], {}, 256);
  assert.equal(outTruncL2.includes(SYNTH_BEARER_JWT), false);
});

test('#371-9 (R4 Minor 1): 인라인 직렬화 JSON 판정(isInlineSerializedJsonStringAt) 닫힘·경계 보강 및 평문 혼합 Fail-Open 차단 검증', () => {
  const S = 'SAMPLE';
  // 1) 감사 보고서 재현(a="[] ...", a="{} ...", a="[{ ...") 및 변형 -> 모두 depth=0 판정 및 시크릿 완전 마스킹
  const plainAfterEqualsCases: Array<{
    name: string;
    raw: string;
    anchor: string;
    forbidden: string[];
    preserved?: string[];
  }> = [
    {
      name: 'a="[] Authorization: Bearer "SAMPLE""',
      raw: `a="[] Authorization: Bearer "${S}""`,
      anchor: 'Authorization',
      forbidden: [S],
    },
    {
      name: 'a="[] Authorization: Bearer "SAMPLE" (후행 따옴표 1개)',
      raw: `a="[] Authorization: Bearer "${S}"`,
      anchor: 'Authorization',
      forbidden: [S],
    },
    {
      name: 'a="{} Authorization: Bearer "SAMPLE""',
      raw: `a="{} Authorization: Bearer "${S}""`,
      anchor: 'Authorization',
      forbidden: [S],
    },
    {
      name: 'a="[{ Authorization: Bearer "SAMPLE""',
      raw: `a="[{ Authorization: Bearer "${S}""`,
      anchor: 'Authorization',
      forbidden: [S],
    },
    {
      name: 'a="[[ Authorization: Bearer "SAMPLE""',
      raw: `a="[[ Authorization: Bearer "${S}""`,
      anchor: 'Authorization',
      forbidden: [S],
    },
    {
      name: 'a="{\\tAuthorization: Bearer "SAMPLE""',
      raw: `a="{\\tAuthorization: Bearer "${S}""`,
      anchor: 'Authorization',
      forbidden: [S],
    },
    {
      name: 'a="\\"unclosed Authorization: Bearer "SAMPLE""',
      raw: `a="\\"unclosed Authorization: Bearer "${S}""`,
      anchor: 'Authorization',
      forbidden: [S],
    },
    {
      name: 'a="[] Authorization: Digest username="u", response="SAMPLE""',
      raw: `a="[] Authorization: Digest username="u", response="${S}""`,
      anchor: 'Authorization',
      forbidden: [S, '"u"'],
    },
    {
      name: 'emptyObj="{}" 뒤 같은 줄 평문 인용 Bearer',
      raw: `emptyObj="{}" Authorization: Bearer "${S}"`,
      anchor: 'Authorization',
      forbidden: [S],
      preserved: ['emptyObj="{}"'],
    },
    {
      name: 'emptyArr="[]" 뒤 같은 줄 평문 인용 Basic',
      raw: `emptyArr="[]" Basic "${SYNTH_BASIC_USER_SECRET}"`,
      anchor: 'Basic',
      forbidden: [SYNTH_BASIC_USER_SECRET],
      preserved: ['emptyArr="[]"'],
    },
  ];

  for (const tc of plainAfterEqualsCases) {
    const cursor = new JsonDepthCursor(tc.raw);
    const idx = tc.raw.indexOf(tc.anchor);
    assert.ok(idx > 0, `[${tc.name}] 앵커 위치 확인`);
    assert.equal(cursor.depthAt(idx), 0, `[${tc.name}] 비-JSON k=v 인용값은 depth=0이어야 한다`);

    const p1 = redactSensitive(tc.raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    const p3 = redactSensitive(p2, [], {});
    for (const secret of tc.forbidden) {
      assert.equal(p1.includes(secret), false, `[${tc.name}] 시크릿 누출 금지(${secret}): ${p1}`);
    }
    for (const keep of tc.preserved ?? []) {
      assert.ok(p1.includes(keep), `[${tc.name}] 비민감 접두 보존(${keep}): ${p1}`);
    }
    assert.equal(p2, p1, `[${tc.name}] 2패스 멱등성 불일치`);
    assert.equal(p3, p2, `[${tc.name}] 3패스 멱등성 불일치`);
  }

  // 2) 정상 logfmt key="<직렬화 JSON>" (객체·배열·중첩 배열 내 객체·루트 문자열·절단 윈도우) 무회귀
  const validAfterEqualsCases: Array<{
    name: string;
    raw: string;
    anchor: string;
    expectedDepth: 1 | 2;
    forbidden: string[];
    preserved: string[];
  }> = [
    {
      name: 'payload="<이중 직렬화 객체>" status=401',
      raw: `payload=${JSON.stringify(JSON.stringify({ msg: `Authorization: CustomScheme code = "${S}"` }))} status=401`,
      anchor: 'Authorization',
      expectedDepth: 2,
      forbidden: [S],
      preserved: ['status=401'],
    },
    {
      name: 'items="<이중 직렬화 배열>", retry=false',
      raw: `items=${JSON.stringify(JSON.stringify([`Authorization: CustomScheme code = "${S}"`]))}, retry=false`,
      anchor: 'Authorization',
      expectedDepth: 2,
      forbidden: [S],
      preserved: ['retry=false'],
    },
    {
      name: 'nested="[{\\"msg\\":...}]"; ok=1',
      raw: `nested=${JSON.stringify(JSON.stringify([{ msg: `Bearer\t${SYNTH_BEARER_JWT}` }]))}; ok=1`,
      anchor: 'Bearer',
      expectedDepth: 2,
      forbidden: [S, SYNTH_BEARER_JWT],
      preserved: ['ok=1'],
    },
    {
      name: 'rootStr="<이중 직렬화 루트 문자열>"',
      raw: `rootStr=${JSON.stringify(JSON.stringify(`Authorization: Bearer "${S}"`))}`,
      anchor: 'Authorization',
      expectedDepth: 2,
      forbidden: [S],
      preserved: ['rootStr='],
    },
    {
      name: 'payload="<선두 따옴표 포함 단일 직렬화 L1 문자열(이스케이프 작은따옴표)>" status=401',
      raw: `ts=1 payload=${JSON.stringify(`"unclosed Authorization: Bearer 'a\\'${S}'`)} status=401`,
      anchor: 'Authorization',
      expectedDepth: 1,
      forbidden: [S],
      preserved: ['ts=1', 'status=401'],
    },
    {
      name: '[INFO] 평문 접두사 뒤 인라인 이중 직렬화 pretty JSON 문자열',
      raw: `[INFO] ${JSON.stringify(JSON.stringify({ a: `Authorization: Bearer 'a\\'${S}'` }, null, 2))} done`,
      anchor: 'Authorization',
      expectedDepth: 2,
      forbidden: [S],
      preserved: ['[INFO]', 'done'],
    },
  ];

  for (const tc of validAfterEqualsCases) {
    const cursor = new JsonDepthCursor(tc.raw);
    const idx = tc.raw.indexOf(tc.anchor);
    assert.ok(idx > 0, `[${tc.name}] 앵커 위치 확인`);
    assert.equal(cursor.depthAt(idx), tc.expectedDepth, `[${tc.name}] 정상 k=v 직렬화 JSON 깊이 유지`);

    const p1 = redactSensitive(tc.raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    for (const secret of tc.forbidden) {
      assert.equal(p1.includes(secret), false, `[${tc.name}] 시크릿 누출 금지(${secret}): ${p1}`);
    }
    for (const keep of tc.preserved) {
      assert.ok(p1.includes(keep), `[${tc.name}] 메타데이터 보존(${keep}): ${p1}`);
    }
    assert.equal(p2, p1, `[${tc.name}] 2패스 멱등성 불일치`);
  }

  // 슬랙 윈도우 절단된 logfmt 직렬화 JSON에서도 depth=2 유지 및 시크릿 누출 0건
  const truncEqRaw = `payload=${JSON.stringify(
    JSON.stringify({ msg: `prefix Bearer\t${SYNTH_BEARER_JWT} ${'z'.repeat(1500)}` }),
  )}`;
  assert.ok(truncEqRaw.length > 256 + 1024);
  const truncEqSlice = truncEqRaw.slice(0, 256);
  assert.equal(new JsonDepthCursor(truncEqSlice).depthAt(truncEqSlice.indexOf('Bearer')), 2);
  assert.equal(redactSensitive(truncEqRaw, [], {}, 256).includes(SYNTH_BEARER_JWT), false);
});

test('#404-1: 이중·다중 직렬화 msg 내 appsecret=\\"...\\"·\\\\\\"...\\\\\\"·작은따옴표·비인용 k=v·쿼리스트링 Fail-Closed 마스킹 및 연쇄 JSON.parse 무결성 검증', () => {
  const SEC1 = 'SYNTH_APPSECRET_D2_01';
  const KEY1 = 'SYNTH_APPKEY_D2_01';
  const SEC2 = 'SYNTH_APPSECRET_D3_02';
  const KEY2 = 'SYNTH_APPKEY_D3_02';
  const SEC_L4 = 'SYNTH_APPSECRET_D4_04';

  const serializedCases: Array<{
    name: string;
    raw: string;
    parseDepth: number;
    forbidden: string[];
    verifyParsed?: (unwrapped: unknown, outerParsed: unknown) => void;
  }> = [
    {
      name: '단일 직렬화 msg 내 appsecret=\\"...\\" appkey=\\"...\\"',
      raw: JSON.stringify({
        msg: `error: appsecret="${SEC1}" appkey="${KEY1}" status=401`,
        code: 'E_AUTH',
      }),
      parseDepth: 1,
      forbidden: [SEC1, KEY1],
      verifyParsed: (u) => {
        const obj = u as { msg: string; code: string };
        assert.equal(obj.code, 'E_AUTH');
        assert.ok(obj.msg.includes('status=401'));
      },
    },
    {
      name: '이중 직렬화 msg 내 detail 속 appsecret=\\\\\\"...\\\\\\" 및 appkey=\\\\\\"...\\\\\\"',
      raw: JSON.stringify({
        msg: JSON.stringify({
          detail: `upstream error: appsecret="${SEC1}" appkey="${KEY1}" retry=false`,
          status: 403,
        }),
        level: 'error',
      }),
      parseDepth: 2,
      forbidden: [SEC1, KEY1],
      verifyParsed: (inner, outer) => {
        assert.equal((outer as { level: string }).level, 'error');
        const innerObj = inner as { detail: string; status: number };
        assert.equal(innerObj.status, 403);
        assert.ok(innerObj.detail.includes('retry=false'));
      },
    },
    {
      name: '이중 직렬화 루트 문자열 내 appsecret=\\\\\\"...\\\\\\" 및 내부 이스케이프 따옴표(\\\\\\\\\\\\\\")',
      raw: JSON.stringify(
        JSON.stringify(`error: appsecret="my\\"${SEC1}\\"tail" appkey="${KEY1}" ok=1`),
      ),
      parseDepth: 2,
      forbidden: [SEC1, KEY1, 'my\\"', 'tail'],
      verifyParsed: (inner) => {
        assert.ok(String(inner).includes('ok=1'));
      },
    },
    {
      name: '단일·이중 직렬화 내 구두점(, / : / } / ])으로 시작하는 인용 시크릿 Fail-Closed 마스킹',
      raw: JSON.stringify({
        msg: JSON.stringify({
          d1: `appsecret=",${SEC1}"`,
          d2: `appkey=":${KEY1}"`,
          d3: `secret="}${SEC2}"`,
          d4: `password="]${KEY2}"`,
        }),
      }),
      parseDepth: 2,
      forbidden: [SEC1, KEY1, SEC2, KEY2],
    },
    {
      name: '이중 직렬화 내 \\\\n·\\\\t 경계 뒤 인용/비인용 appsecret 및 말미 비인용 k=v 닫는 \\" 보존',
      raw: JSON.stringify({
        msg: JSON.stringify({
          detail: `line1\nappsecret\t=\t"${SEC1}"\nappkey=${KEY1}`,
          trailingUnquoted: `prefix appsecret=${SEC2}`,
          other: 'keep_me',
        }),
      }),
      parseDepth: 2,
      forbidden: [SEC1, KEY1, SEC2],
      verifyParsed: (inner) => {
        const obj = inner as { detail: string; trailingUnquoted: string; other: string };
        assert.equal(obj.other, 'keep_me');
        assert.ok(obj.detail.includes('line1\n'));
        assert.equal(obj.trailingUnquoted, 'prefix appsecret=[REDACTED]');
      },
    },
    {
      name: '이중 직렬화 내 작은따옴표·이스케이프 아포스트로피(\\\\\\\')·미닫힘 큰/작은따옴표 + 형제 필드 보존',
      raw: JSON.stringify({
        msg: JSON.stringify({
          sqClosed: `appsecret='a\\'${SEC1}' status=401`,
          sqInspect: `{ 'appsecret': 'b\\'${KEY1}' }`,
          dqUnclosed: `error: appsecret="${SEC2}`,
          sqUnclosed: `error: appkey='${KEY2}`,
          sibling: 'keep_sibling',
        }),
      }),
      parseDepth: 2,
      forbidden: [SEC1, KEY1, SEC2, KEY2],
      verifyParsed: (inner) => {
        const obj = inner as Record<string, string>;
        assert.equal(obj.sibling, 'keep_sibling');
        assert.ok(obj.sqClosed!.includes('status=401'));
      },
    },
    {
      name: '접두 문구("원문 응답: {...}")가 포함된 msg 내 인라인 이중 직렬화 JSON 마스킹',
      raw: JSON.stringify({
        msg: `원문 응답: ${JSON.stringify({
          detail: `appsecret="${SEC1}" Authorization: Bearer 'a\\'${KEY1}'`,
          cano: 50123456,
        })}`,
        ok: false,
      }),
      parseDepth: 1,
      forbidden: [SEC1, KEY1, '50123456'],
      verifyParsed: (outer) => {
        const obj = outer as { msg: string; ok: boolean };
        assert.equal(obj.ok, false);
        const innerJson = obj.msg.slice('원문 응답: '.length);
        const innerParsed = JSON.parse(innerJson) as { detail: string; cano: string };
        assert.equal(innerParsed.cano, '[REDACTED]');
      },
    },
    {
      name: '삼중 직렬화(depth=3) msg 내 JSON 키·숫자 원시값·인라인 appsecret=\\\\\\\\\\\\\\"...\\\\\\\\\\\\\\"·비인용 k=v 마스킹',
      raw: JSON.stringify({
        outer: JSON.stringify({
          msg: JSON.stringify({
            appsecret: SEC1,
            cano: 50998877,
            detail: `line1\nappsecret\t=\t"${SEC2}" appkey=${KEY2}`,
            keep: 'safe_val',
          }),
        }),
      }),
      parseDepth: 3,
      forbidden: [SEC1, SEC2, KEY2, '50998877'],
      verifyParsed: (inner3) => {
        const obj = inner3 as { appsecret: string; cano: string; detail: string; keep: string };
        assert.equal(obj.appsecret, '[REDACTED]');
        assert.equal(obj.cano, '[REDACTED]');
        assert.equal(obj.keep, 'safe_val');
      },
    },
    {
      name: '사중 직렬화(depth=4) 루트 체인 내 appsecret 인용·JSON 키 마스킹',
      raw: JSON.stringify(
        JSON.stringify(
          JSON.stringify(
            JSON.stringify({
              appsecret: SEC1,
              detail: `appsecret="${SEC_L4}"`,
              ok: 1,
            }),
          ),
        ),
      ),
      parseDepth: 4,
      forbidden: [SEC1, SEC_L4],
      verifyParsed: (inner4) => {
        const obj = inner4 as { appsecret: string; detail: string; ok: number };
        assert.equal(obj.appsecret, '[REDACTED]');
        assert.equal(obj.ok, 1);
      },
    },
    {
      name: '이중 직렬화 msg 내 절대/상대 URL 쿼리스트링(인용 포함)·웹훅 마스킹 및 JSON.parse 무결성',
      raw: JSON.stringify({
        msg: JSON.stringify({
          url1: `https://openapi.example.test/uapi/domestic-stock/v1/order?appsecret=${SEC1}&appkey=${KEY1}`,
          url2: `https://openapi.example.test/oauth2/token?a=1&appsecret="${SEC2}"&b=2`,
          relPath: `/api/check?appkey=${KEY2}&mode=paper`,
          multilineUrl: `GET https://openapi.example.test/uapi/quote?appsecret=${SEC1}\nnext_line=preserved`,
          webhook: `https://hooks.slack.com/services/T999/B999/${SEC_L4}`,
          status: 502,
        }),
      }),
      parseDepth: 2,
      forbidden: [SEC1, KEY1, SEC2, KEY2, SEC_L4, 'T999', 'B999'],
      verifyParsed: (inner) => {
        const obj = inner as Record<string, unknown>;
        assert.equal(obj.status, 502);
        assert.equal(obj.url1, 'https://openapi.example.test/uapi/domestic-stock/v1/order');
        assert.equal(obj.url2, 'https://openapi.example.test/oauth2/token');
        assert.equal(obj.relPath, '/api/check');
        assert.ok(String(obj.multilineUrl).includes('\nnext_line=preserved'));
        assert.equal(obj.webhook, 'https://hooks.slack.com/services/[REDACTED]');
      },
    },
    {
      name: '단일·이중·삼중 직렬화 내 빈 값(appsecret=)이 바깥 JSON 닫는 따옴표 및 후속 k="v" 시크릿/메타데이터를 침범하지 않음',
      raw: JSON.stringify({
        d1Empty: 'error: appsecret=',
        d1EmptyBeforeQuoted: `appsecret= appkey="${KEY1}" status=401`,
        d2Wrap: JSON.stringify({
          detail: 'error: appsecret=',
          emptyBeforeSingle: `appsecret= appkey='${KEY2}' status=401`,
          emptyBeforeMeta: 'appsecret= status=401',
          next: 'keep_d2',
        }),
        d3Wrap: JSON.stringify({
          msg: JSON.stringify({ detail: 'error: appsecret=', next: 'keep_d3' }),
        }),
        after: 'keep_d1',
      }),
      parseDepth: 1,
      forbidden: [KEY1, KEY2],
      verifyParsed: (outer) => {
        const o = outer as {
          d1Empty: string;
          d1EmptyBeforeQuoted: string;
          d2Wrap: string;
          d3Wrap: string;
          after: string;
        };
        assert.equal(o.after, 'keep_d1');
        assert.equal(o.d1EmptyBeforeQuoted, 'appsecret= appkey=[REDACTED] status=401');
        const p2 = JSON.parse(o.d2Wrap) as {
          detail: string;
          emptyBeforeSingle: string;
          emptyBeforeMeta: string;
          next: string;
        };
        assert.equal(p2.next, 'keep_d2');
        assert.equal(p2.emptyBeforeSingle, 'appsecret= appkey=[REDACTED] status=401');
        assert.equal(p2.emptyBeforeMeta, 'appsecret= status=401');
        const p3Outer = JSON.parse(o.d3Wrap) as { msg: string };
        const p3Inner = JSON.parse(p3Outer.msg) as { detail: string; next: string };
        assert.equal(p3Inner.next, 'keep_d3');
      },
    },
  ];

  // maxLength 윈도우 절단 경계에 걸린 이중 직렬화 appsecret=\\\"...\\\" 잔여 조각 0건 검증
  const truncDoubleSecret = JSON.stringify({
    msg: JSON.stringify({
      detail: `prefix appsecret="${'S'.repeat(1_200)}" tail`,
    }),
  });
  const outTruncDouble = redactSensitive(truncDoubleSecret, [], {}, 64);
  assert.equal(outTruncDouble.includes('SSSS'), false, `절단 경계 이중 직렬화 시크릿 조각 누출 금지: ${outTruncDouble}`);
  assert.ok(outTruncDouble.includes('appsecret=[REDACTED]'), `절단 경계 마스킹 표식 포함 필수: ${outTruncDouble}`);

  const unwrapJsonDepth = (input: string, depth: number): { outer: unknown; inner: unknown } => {
    let cur: unknown = input;
    let first: unknown;
    for (let d = 0; d < depth; d += 1) {
      if (typeof cur === 'string') {
        cur = JSON.parse(cur);
      } else if (cur && typeof cur === 'object') {
        const rec = cur as Record<string, unknown>;
        const strKey = ['msg', 'outer', 'wrapped'].find((k) => typeof rec[k] === 'string');
        assert.ok(strKey, `depth=${d + 1} 언래핑 대상 문자열 필드가 존재해야 한다`);
        cur = JSON.parse(rec[strKey] as string);
      }
      if (d === 0) first = cur;
    }
    return { outer: first, inner: cur };
  };

  for (const tc of serializedCases) {
    const p1 = redactSensitive(tc.raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    const p3 = redactSensitive(p2, [], {});

    for (const secret of tc.forbidden) {
      assert.equal(p1.includes(secret), false, `[${tc.name}] 민감값 평문 잔존 금지(${secret}): ${p1}`);
    }
    assert.equal(p2, p1, `[${tc.name}] 2패스 멱등성 불일치`);
    assert.equal(p3, p2, `[${tc.name}] 3패스 멱등성 불일치`);

    let unwrapped!: { outer: unknown; inner: unknown };
    assert.doesNotThrow(() => {
      unwrapped = unwrapJsonDepth(p1, tc.parseDepth);
    }, `[${tc.name}] ${tc.parseDepth}단계 JSON.parse 무결성 실패: ${p1}`);
    tc.verifyParsed?.(unwrapped.inner, unwrapped.outer);
  }
});

test('#404-2: 신규 민감 키 acct_pw·crtfc_key의 필드 판별·JSON·쿼리스트링·k=v·이중 직렬화·구조화 객체 마스킹 검증', () => {
  const PW_SEC = 'SYNTH_ACCT_PW_9081';
  const DART_SEC = 'SYNTH_DART_CRTFC_KEY_abcdef123456';

  // 1) isSensitiveFieldName 정규화·접미 판별 및 비민감 유사 키 비오탐 확인
  for (const sensitiveKey of [
    'acct_pw',
    'acctPw',
    'acct-pw',
    'ACCT_PW',
    'kis_acct_pw',
    'kisAcctPw',
    'order_acct_pw',
    'crtfc_key',
    'crtfcKey',
    'crtfc-key',
    'CRTFC_KEY',
    'opendart_crtfc_key',
    'opendartCrtfcKey',
    'dart_crtfc_key',
  ]) {
    assert.equal(
      isSensitiveFieldName(sensitiveKey),
      true,
      `민감 키로 판정되어야 한다: ${sensitiveKey}`,
    );
  }

  for (const safeKey of [
    'acct_type',
    'acct_status',
    'account_name',
    'crtfc_yn',
    'crtfc_status',
    'corp_code',
    'bgn_de',
  ]) {
    assert.equal(
      isSensitiveFieldName(safeKey),
      false,
      `비민감 키는 오탐 판정되면 안 된다: ${safeKey}`,
    );
  }

  // 2) JSON·이중 직렬화 JSON·숫자 원시값·k=v·k="v"·쿼리스트링·폼 본문 전 포맷 검증
  const formatCases: Array<{
    name: string;
    raw: string;
    forbidden: string[];
    preserved?: string[];
    parseDepth?: 1 | 2;
  }> = [
    {
      name: '단일 JSON 문자열 및 숫자 원시값 acct_pw / crtfc_key',
      raw: JSON.stringify({
        acct_pw: PW_SEC,
        acctPw: PW_SEC,
        crtfc_key: DART_SEC,
        crtfcKey: DART_SEC,
        kis_acct_pw: 135790,
        corp_code: '00126380',
      }),
      forbidden: [PW_SEC, DART_SEC, '135790'],
      preserved: ['00126380'],
      parseDepth: 1,
    },
    {
      name: '이중 직렬화 msg 내 JSON 키 및 인라인 acct_pw=\\\\\\"...\\\\\\"·crtfc_key=\\\\\\"...\\\\\\"',
      raw: JSON.stringify({
        msg: JSON.stringify({
          acct_pw: PW_SEC,
          crtfc_key: DART_SEC,
          detail: `failed: acct_pw="${PW_SEC}" crtfc_key="${DART_SEC}" acct-pw='${PW_SEC}' corp_code=00126380`,
        }),
      }),
      forbidden: [PW_SEC, DART_SEC],
      preserved: ['corp_code=00126380'],
      parseDepth: 2,
    },
    {
      name: 'OpenDART 절대 URL 쿼리스트링 crtfc_key 제거 및 이중 직렬화 JSON 무결성',
      raw: JSON.stringify({
        msg: JSON.stringify({
          requestUrl: `https://opendart.fss.or.kr/api/list.json?crtfc_key=${DART_SEC}&bgn_de=20261209&page_count=100`,
          status: 200,
        }),
      }),
      forbidden: [DART_SEC],
      preserved: ['https://opendart.fss.or.kr/api/list.json'],
      parseDepth: 2,
    },
    {
      name: '상대 경로 쿼리스트링 및 URL-encoded 폼 본문(k=v&k2=v2)',
      raw: `GET /api/list.json?crtfc_key=${DART_SEC}&acct_pw=${PW_SEC} body: crtfc_key=${DART_SEC}&acct_pw=${PW_SEC}&corp_code=00126380`,
      forbidden: [DART_SEC, PW_SEC],
      preserved: ['GET /api/list.json', 'corp_code=00126380'],
    },
    {
      name: '평문 logfmt k=v / k: "v" / 대소문자·하이픈 변형',
      raw: `ACCT_PW="${PW_SEC}" CRTFC-KEY: ${DART_SEC}, kis_acct_pw=${PW_SEC}; opendart_crtfc_key='${DART_SEC}' status=400`,
      forbidden: [PW_SEC, DART_SEC],
      preserved: ['status=400'],
    },
  ];

  for (const tc of formatCases) {
    const p1 = redactSensitive(tc.raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    for (const secret of tc.forbidden) {
      assert.equal(p1.includes(secret), false, `[${tc.name}] 민감값 누출 금지(${secret}): ${p1}`);
    }
    for (const keep of tc.preserved ?? []) {
      assert.ok(p1.includes(keep), `[${tc.name}] 비민감 문맥 보존(${keep}): ${p1}`);
    }
    assert.equal(p2, p1, `[${tc.name}] 2패스 멱등성 불일치`);
    if (tc.parseDepth === 1) {
      assert.doesNotThrow(() => JSON.parse(p1), `[${tc.name}] JSON.parse 실패`);
    } else if (tc.parseDepth === 2) {
      assert.doesNotThrow(() => {
        const outer = JSON.parse(p1) as { msg: string };
        JSON.parse(outer.msg);
      }, `[${tc.name}] 이중 JSON.parse 실패`);
    }
  }

  // 3) redactSensitiveValue 구조화 객체 + Error.cause 체인 마스킹 검증
  const errWithSecrets = new Error(`OpenDART failed: crtfc_key="${DART_SEC}"`, {
    cause: {
      acct_pw: PW_SEC,
      crtfcKey: DART_SEC,
      corp_code: '00126380',
    },
  });
  const safeStruct = redactSensitiveValue(
    {
      kisAcctPw: PW_SEC,
      opendart_crtfc_key: DART_SEC,
      err: errWithSecrets,
      meta: { acct_type: '01', crtfc_yn: 'Y' },
    },
    [],
    {},
  );
  const serializedStruct = JSON.stringify(safeStruct);
  assert.equal(serializedStruct.includes(PW_SEC), false);
  assert.equal(serializedStruct.includes(DART_SEC), false);
  assert.equal(safeStruct.kisAcctPw, '[REDACTED]');
  assert.equal(safeStruct.opendart_crtfc_key, '[REDACTED]');
  assert.deepEqual(safeStruct.meta, { acct_type: '01', crtfc_yn: 'Y' });
});

test('#404-3: 정상 로그 과도 마스킹(false positive) 0건, #391 n1 다중 인라인 구분자 깊이 정합성 및 16→64→128KiB O(N) 선형 시간 검증', () => {
  // 1) 정상 운영·매매·리서치·DART 로그 문자열 오탐 0건 회귀 확인
  const safeLogs = [
    '[INFO] market-sync completed: symbol=069500 bars=240 elapsedMs=18',
    JSON.stringify({
      level: 'info',
      msg: 'order check ok: acct_type=01 crtfc_yn=Y corp_code=00126380 status=200',
    }),
    JSON.stringify({
      level: 'warn',
      msg: JSON.stringify({
        detail: 'retry backoff scheduled: attempt=2 delayMs=500 reason="upstream_503"',
        acct_status: 'ACTIVE',
        crtfc_status: 'VERIFIED',
      }),
    }),
    'path\\\\nappsecret_notice_is_plain_identifier_without_kv',
    JSON.stringify(JSON.stringify({ msg: 'Bearer\\tLiteralNotAToken and key_count=3' })),
  ];

  for (const safe of safeLogs) {
    assert.equal(redactSensitive(safe, [], {}), safe, `정상 로그 오탐 마스킹 금지: ${safe}`);
  }

  // 2) #391 n1: = 뿐 아니라 공백·\t·:·,·;·( 뒤 인라인 직렬화 JSON 문자열 깊이(2) 정확 판정 및 비-JSON 거부(0)
  const innerL2 = JSON.stringify(JSON.stringify({ a: 'Authorization: Bearer "SAMPLE"' }));
  for (const [label, prefix] of [
    ['등호(=)', 'payload='],
    ['공백( )', '[INFO] '],
    ['탭(\\t)', '[INFO]\t'],
    ['콜론(:)', 'payload:'],
    ['콤마(,)', 'first,'],
    ['세미콜론(;)', 'first;'],
    ['여는 괄호(()', 'log('],
  ] as const) {
    const raw = `${prefix}${innerL2}${prefix === 'log(' ? ')' : ' ok=1'}`;
    const cursor = new JsonDepthCursor(raw);
    assert.equal(
      cursor.depthAt(raw.indexOf('Authorization')),
      2,
      `[#391 n1 ${label}] 인라인 직렬화 JSON은 depth=2로 판정되어야 한다`,
    );
    const out = redactSensitive(raw, [], {});
    assert.equal(out.includes('SAMPLE'), false, `[#391 n1 ${label}] 시크릿 누출 금지: ${out}`);
  }

  for (const nonJsonPrefix of ['payload:', '[INFO] ', 'first,', 'first;', 'log(']) {
    const rawNonJson = `${nonJsonPrefix}"[] Authorization: Bearer "SAMPLE""${nonJsonPrefix === 'log(' ? ')' : ''}`;
    const cursor = new JsonDepthCursor(rawNonJson);
    assert.equal(
      cursor.depthAt(rawNonJson.indexOf('Authorization')),
      0,
      `[#391 n1 ${nonJsonPrefix}] 비-JSON 인용 문자열은 depth=0이어야 한다`,
    );
    assert.equal(redactSensitive(rawNonJson, [], {}).includes('SAMPLE'), false);
  }

  // 3) 대용량·적대적 이중/다중 직렬화 입력 16→64→128KiB 5회 중앙값 O(N) 선형 처리 시간 검증
  const measureMedian5 = (fn: () => void): number => {
    for (let i = 0; i < 3; i += 1) fn();
    const samples: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const t0 = performance.now();
      fn();
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    return samples[2]!;
  };

  const MAX_LEN = 320 * 1024;
  const benches: Array<{
    name: string;
    build: (n: number) => string;
    verify: (out: string) => void;
  }> = [
    {
      name: '이중 직렬화 appsecret=\\\\\\"...\\\\\\" + 이스케이프 백슬래시 대량 반복',
      build: (n) =>
        JSON.stringify({
          msg: JSON.stringify({
            detail: `${'acct_type=01 '.repeat(Math.floor(n / 26))}appsecret="SYNTH_BENCH_SEC" ${'a\\\\b '.repeat(Math.floor(n / 20))}`,
          }),
        }),
      verify: (out) => {
        assert.equal(out.includes('SYNTH_BENCH_SEC'), false);
        const outer = JSON.parse(out) as { msg: string };
        JSON.parse(outer.msg);
      },
    },
    {
      name: '적대적 미매칭 민감 키 접두 + 다중 백슬래시 따옴표 폭탄',
      build: (n) =>
        JSON.stringify({
          msg: JSON.stringify({
            detail: `${'appsecret_note ' .repeat(Math.floor(n / 30))}${'\\"x\\" '.repeat(Math.floor(n / 24))}crtfc_key="SYNTH_BENCH_DART"`,
          }),
        }),
      verify: (out) => {
        assert.equal(out.includes('SYNTH_BENCH_DART'), false);
        const outer = JSON.parse(out) as { msg: string };
        JSON.parse(outer.msg);
      },
    },
    {
      name: '이중 직렬화 대용량 쿼리스트링 URL',
      build: (n) =>
        JSON.stringify({
          msg: JSON.stringify({
            url: `https://opendart.fss.or.kr/api/list.json?${'p=1&'.repeat(Math.floor(n / 8))}crtfc_key=SYNTH_BENCH_QS`,
            status: 200,
          }),
        }),
      verify: (out) => {
        assert.equal(out.includes('SYNTH_BENCH_QS'), false);
        const outer = JSON.parse(out) as { msg: string };
        const inner = JSON.parse(outer.msg) as { url: string; status: number };
        assert.equal(inner.url, 'https://opendart.fss.or.kr/api/list.json');
        assert.equal(inner.status, 200);
      },
    },
    {
      name: '쿼리스트링 없는 http:// 및 /uapi/ 대량 반복(m3 O(N) 검증)',
      build: (n) =>
        `${'http://'.repeat(Math.floor(n / 14))} ${'/uapi/item'.repeat(Math.floor(n / 20))}`,
      verify: (out) => {
        assert.ok(out.startsWith('http://'));
      },
    },
  ];

  for (const b of benches) {
    const s16 = b.build(16_384);
    const s64 = b.build(65_536);
    const s128 = b.build(131_072);
    let out128 = '';
    const m16 = measureMedian5(() => {
      redactSensitive(s16, [], {}, MAX_LEN);
    });
    const m64 = measureMedian5(() => {
      redactSensitive(s64, [], {}, MAX_LEN);
    });
    const m128 = measureMedian5(() => {
      out128 = redactSensitive(s128, [], {}, MAX_LEN);
    });
    b.verify(out128);
    assert.ok(
      m128 < 500 && m128 < Math.max(50, m16 * 20) && m128 < Math.max(50, m64 * 5),
      `[${b.name}] 16→64→128KiB O(N) 선형성 초과(16KiB=${m16.toFixed(2)}ms, 64KiB=${m64.toFixed(2)}ms, 128KiB=${m128.toFixed(2)}ms)`,
    );
  }
});

test('#404-4 (R2 감사 보완 M1·m1·m2·m3): 공백 뒤 비민감 k=v 형태 시크릿 Fail-Closed 마스킹, 백슬래시 포함 URL userinfo, 지수 표기 숫자 원시값 및 반복 http:// 선형성 검증', () => {
  // 1) [Major M1] 구분자 뒤 공백 이후 '=' 포함 시크릿 9종 + 인용 결합 변형 전수 Fail-Closed 마스킹
  const m1Cases: Array<{
    name: string;
    raw: string;
    forbidden: string[];
    preserved?: string[];
    parseDepth?: 1 | 2;
  }> = [
    {
      name: '1. password: Abc=123xyz',
      raw: 'password: Abc=123xyz',
      forbidden: ['Abc', '123xyz'],
    },
    {
      name: '2. password= Abc=123xyz',
      raw: 'password= Abc=123xyz',
      forbidden: ['Abc', '123xyz'],
    },
    {
      name: '3. passwd: P4ss=w0rd!',
      raw: 'passwd: P4ss=w0rd!',
      forbidden: ['P4ss', 'w0rd!'],
    },
    {
      name: '4. secret: hunter2=status',
      raw: 'secret: hunter2=status',
      forbidden: ['hunter2', '=status'],
    },
    {
      name: '5. token: abc.def=ghi',
      raw: 'token: abc.def=ghi',
      forbidden: ['abc.def', 'ghi'],
    },
    {
      name: '6. password:\\tAbc=123xyz',
      raw: 'password:\tAbc=123xyz',
      forbidden: ['Abc', '123xyz'],
    },
    {
      name: '7. password: abc = def',
      raw: 'password: abc = def',
      forbidden: ['abc', 'def'],
    },
    {
      name: '8. JSON msg 내 password: Abc=123xyz user=x (시크릿 마스킹 + 후속 user=x 보존)',
      raw: JSON.stringify({ msg: 'login failed password: Abc=123xyz user=x' }),
      forbidden: ['Abc', '123xyz'],
      preserved: ['login failed ', ' user=x'],
      parseDepth: 1,
    },
    {
      name: '9. 이중 직렬화 d2 msg 내 password: Abc=123xyz 연쇄 JSON.parse 무결성',
      raw: JSON.stringify({ msg: JSON.stringify({ log: 'password: Abc=123xyz' }) }),
      forbidden: ['Abc', '123xyz'],
      parseDepth: 2,
    },
    {
      name: '10. 공백 뒤 abc="def" 및 abc=\'def\' 형태 시크릿 Fail-Closed 마스킹 + status=401 보존',
      raw: `password: abc="def_sec" status=401 | secret= lhs='rhs_sec' retry=false`,
      forbidden: ['abc', 'def_sec', 'lhs', 'rhs_sec'],
      preserved: ['status=401', 'retry=false'],
    },
  ];

  for (const tc of m1Cases) {
    const p1 = redactSensitive(tc.raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    assert.ok(p1.includes('[REDACTED]'), `[M1 ${tc.name}] 마스킹 표식 누락: ${p1}`);
    for (const leak of tc.forbidden) {
      assert.equal(p1.includes(leak), false, `[M1 ${tc.name}] 평문 누출 금지(${leak}): ${p1}`);
    }
    for (const keep of tc.preserved ?? []) {
      assert.ok(p1.includes(keep), `[M1 ${tc.name}] 비민감 문맥 보존(${keep}): ${p1}`);
    }
    assert.equal(p2, p1, `[M1 ${tc.name}] 2패스 멱등성 불일치`);
    if (tc.parseDepth === 1) {
      assert.doesNotThrow(() => JSON.parse(p1), `[M1 ${tc.name}] JSON.parse 실패: ${p1}`);
    } else if (tc.parseDepth === 2) {
      assert.doesNotThrow(() => {
        const outer = JSON.parse(p1) as { msg: string };
        JSON.parse(outer.msg);
      }, `[M1 ${tc.name}] 이중 JSON.parse 실패: ${p1}`);
    }
  }

  // 2) [Minor m1] 백슬래시 포함 URL userinfo 마스킹 및 직렬화 깊이별 닫는 따옴표/형제 이메일 보존
  const m1UrlPlain = redactSensitive('GET https://user:pa\\ss@host.example/x?foo=1', [], {});
  assert.equal(m1UrlPlain, 'GET https://[REDACTED]@host.example/x');
  assert.equal(m1UrlPlain.includes('pa\\ss'), false);

  const m1UrlD1 = redactSensitive(
    JSON.stringify({ url: 'https://user:pa\\ss@host.example/x', email: 'alice@example.com' }),
    [],
    {},
  );
  const parsedUrlD1 = JSON.parse(m1UrlD1) as { url: string; email: string };
  assert.equal(parsedUrlD1.url, 'https://[REDACTED]@host.example/x');
  assert.equal(parsedUrlD1.email, 'alice@example.com');

  const m1UrlD2 = redactSensitive(
    JSON.stringify({
      msg: JSON.stringify({
        noAuthUrl: 'https://host.example',
        authUrl: 'https://admin:sec\\ret\\@host.example/v1',
        contact: 'ops@example.com',
      }),
    }),
    [],
    {},
  );
  const parsedUrlD2 = JSON.parse((JSON.parse(m1UrlD2) as { msg: string }).msg) as {
    noAuthUrl: string;
    authUrl: string;
    contact: string;
  };
  assert.equal(parsedUrlD2.noAuthUrl, 'https://host.example');
  assert.equal(parsedUrlD2.authUrl, 'https://[REDACTED]@host.example/v1');
  assert.equal(parsedUrlD2.contact, 'ops@example.com');

  // JSON 개행(\n) 뒤 다음 줄 이메일 주소와 오결합하지 않아야 한다
  const urlThenNewlineEmail = redactSensitive(
    JSON.stringify({ msg: 'https://host.example\nalice@example.com' }),
    [],
    {},
  );
  assert.equal(
    (JSON.parse(urlThenNewlineEmail) as { msg: string }).msg,
    'https://host.example\nalice@example.com',
  );

  // 3) [Minor m2] JSON 지수 표기 숫자 원시값(d0~d3) Fail-Closed 마스킹
  const expD0 = redactSensitive('{"cano": 5012e3, "acct_pw": 1234E+2, "token": -9.8e-1, "ok": 1e2}', [], {});
  const parsedExpD0 = JSON.parse(expD0) as Record<string, unknown>;
  assert.equal(parsedExpD0.cano, '[REDACTED]');
  assert.equal(parsedExpD0.acct_pw, '[REDACTED]');
  assert.equal(parsedExpD0.token, '[REDACTED]');
  assert.equal(parsedExpD0.ok, 100);

  const expD3Raw = JSON.stringify({
    a: JSON.stringify({
      msg: '{"cano":5012e3,"acct_pw":1234E2,"safe":5}',
    }),
  });
  const expD3Out = redactSensitive(expD3Raw, [], {});
  assert.equal(expD3Out.includes('5012e3'), false);
  assert.equal(expD3Out.includes('1234E2'), false);
  const expD3Inner = JSON.parse(
    (JSON.parse((JSON.parse(expD3Out) as { a: string }).a) as { msg: string }).msg,
  ) as { cano: string; acct_pw: string; safe: number };
  assert.equal(expD3Inner.cano, '[REDACTED]');
  assert.equal(expD3Inner.acct_pw, '[REDACTED]');
  assert.equal(expD3Inner.safe, 5);
});

test('#404-5 (R3 감사 보완 R2-M1·R2-m1·R2-n1·R2-n2): 다중 URL 목록 userinfo 커서 점프 회귀 봉합, 메타데이터 키 형태 시크릿 Fail-Closed 마스킹 및 다중 직렬화 리터럴 \\n/\\t 보호 검증', () => {
  const wrapAtDepth = (base: string, depth: 0 | 1 | 2 | 3): string => {
    if (depth === 0) return base;
    if (depth === 1) return JSON.stringify({ msg: base });
    if (depth === 2) return JSON.stringify({ msg: JSON.stringify({ log: base }) });
    return JSON.stringify({ outer: JSON.stringify({ msg: JSON.stringify({ log: base }) }) });
  };

  const unwrapAtDepth = (input: string, depth: 0 | 1 | 2 | 3): string => {
    if (depth === 0) return input;
    const p1 = JSON.parse(input) as Record<string, string>;
    if (depth === 1) return p1.msg!;
    if (depth === 2) return (JSON.parse(p1.msg!) as { log: string }).log;
    const p2 = JSON.parse(p1.outer!) as { msg: string };
    return (JSON.parse(p2.msg) as { log: string }).log;
  };

  // 1) [Major R2-M1] 다중 URL 목록(콤마·세미콜론·파이프·괄호·인접 스킴) 6종 + 비밀번호 내 ,/; 포함 케이스 (d0~d3 전수)
  const urlListFixtures: Array<{ name: string; raw: string; expected: string }> = [
    {
      name: '1. origins 콤마 구분 2번째 URL userinfo',
      raw: 'origins=https://a.example,https://user:SYNTHPW@b.example/x',
      expected: 'origins=https://a.example,https://[REDACTED]@b.example/x',
    },
    {
      name: '2. proxy 포트 포함 콤마 구분 2번째 URL userinfo',
      raw: 'proxy=http://a:1,http://u:SYNTHPW@p:8080',
      expected: 'proxy=http://a:1,http://[REDACTED]@p:8080',
    },
    {
      name: '3. 세미콜론(;) 구분 2번째 URL userinfo',
      raw: 'https://a.example;https://user:SYNTHPW@b.example',
      expected: 'https://a.example;https://[REDACTED]@b.example',
    },
    {
      name: '4. 파이프(|) 구분 2번째 URL userinfo',
      raw: 'https://a.example|http://u:SYNTHPW@b.example',
      expected: 'https://a.example|http://[REDACTED]@b.example',
    },
    {
      name: '5. 닫는 괄호()) 직후 2번째 URL userinfo',
      raw: '(https://a.example)https://u:SYNTHPW@b',
      expected: '(https://a.example)https://[REDACTED]@b',
    },
    {
      name: '6. 공백·구분자 없이 인접한 https://xhttps:// userinfo',
      raw: 'https://xhttps://u:SYNTHPW@h/',
      expected: 'https://xhttps://[REDACTED]@h/',
    },
    {
      name: '7. 단일 URL 비밀번호 내 콤마(,)·세미콜론(;) 포함 userinfo 정상 마스킹',
      raw: 'https://user:p,a;ss_SYNTHPW@host.example/x',
      expected: 'https://[REDACTED]@host.example/x',
    },
    {
      name: '8. 양쪽 URL 모두 userinfo 포함 콤마 목록',
      raw: 'https://u1:SYNTHPW@a.example,https://u2:SYNTHPW@b.example',
      expected: 'https://[REDACTED]@a.example,https://[REDACTED]@b.example',
    },
    {
      name: '9. 첫 URL에 경로(/v1) 포함 + 콤마 구분 2·3번째 URL userinfo',
      raw: 'origins=https://a.example/v1,http://b.example,https://user:SYNTHPW@c.example/x',
      expected: 'origins=https://a.example/v1,http://b.example,https://[REDACTED]@c.example/x',
    },
  ];

  for (const uf of urlListFixtures) {
    for (const depth of [0, 1, 2, 3] as const) {
      const wrapped = wrapAtDepth(uf.raw, depth);
      const p1 = redactSensitive(wrapped, [], {});
      const p2 = redactSensitive(p1, [], {});
      assert.equal(
        p1.includes('SYNTHPW'),
        false,
        `[R2-M1 ${uf.name} d=${depth}] SYNTHPW 누출 금지: ${p1}`,
      );
      assert.equal(p2, p1, `[R2-M1 ${uf.name} d=${depth}] 2패스 멱등성 불일치`);
      const actualInner = unwrapAtDepth(p1, depth);
      assert.equal(
        actualInner,
        uf.expected,
        `[R2-M1 ${uf.name} d=${depth}] 언래핑 결과 불일치`,
      );
    }
  }

  // 2) [Minor R2-m1] 메타데이터 키 이름으로 시작하는 시크릿 값(status=hunter2, code=SYNTHPW9, host=SYNTHPW9 등) d0~d3 전수 Fail-Closed 마스킹
  const metadataShapedSecrets: Array<{
    name: string;
    raw: string;
    forbidden: string[];
    expected: string;
  }> = [
    {
      name: 'password: status=hunter2',
      raw: 'password: status=hunter2',
      forbidden: ['hunter2', 'status=hunter2'],
      expected: 'password=[REDACTED]',
    },
    {
      name: 'password= status=hunter2',
      raw: 'password= status=hunter2',
      forbidden: ['hunter2'],
      expected: 'password=[REDACTED]',
    },
    {
      name: 'password: code=SYNTHPW9',
      raw: 'password: code=SYNTHPW9',
      forbidden: ['SYNTHPW9'],
      expected: 'password=[REDACTED]',
    },
    {
      name: 'password= code=SYNTHPW9',
      raw: 'password= code=SYNTHPW9',
      forbidden: ['SYNTHPW9'],
      expected: 'password=[REDACTED]',
    },
    {
      name: 'password: host=SYNTHPW9 next',
      raw: 'password: host=SYNTHPW9 next',
      forbidden: ['SYNTHPW9'],
      expected: 'password=[REDACTED] next',
    },
    {
      name: 'password= host=SYNTHPW9 next',
      raw: 'password= host=SYNTHPW9 next',
      forbidden: ['SYNTHPW9'],
      expected: 'password=[REDACTED] next',
    },
    {
      name: 'secret: reason=SYNTHPW9',
      raw: 'secret: reason=SYNTHPW9',
      forbidden: ['SYNTHPW9'],
      expected: 'secret=[REDACTED]',
    },
    {
      name: 'password: status=401 (콜론 구분자는 숫자여도 Fail-Closed 마스킹)',
      raw: 'password: status=401',
      forbidden: ['status=401'],
      expected: 'password=[REDACTED]',
    },
  ];

  for (const ms of metadataShapedSecrets) {
    for (const depth of [0, 1, 2, 3] as const) {
      const wrapped = wrapAtDepth(ms.raw, depth);
      const p1 = redactSensitive(wrapped, [], {});
      const p2 = redactSensitive(p1, [], {});
      for (const secret of ms.forbidden) {
        assert.equal(
          p1.includes(secret),
          false,
          `[R2-m1 ${ms.name} d=${depth}] 시크릿 누출 금지(${secret}): ${p1}`,
        );
      }
      assert.equal(p2, p1, `[R2-m1 ${ms.name} d=${depth}] 2패스 멱등성 불일치`);
      assert.equal(
        unwrapAtDepth(p1, depth),
        ms.expected,
        `[R2-m1 ${ms.name} d=${depth}] 기대 결과 불일치`,
      );
    }
  }

  // 빈 `key=` 뒤 검증된 안전 비민감 메타데이터 리터럴(status=401, method=GET, retry=false, elapsed=15ms)은 기존처럼 보존
  for (const safeEmptyKv of [
    'appsecret= status=401',
    'appsecret= method=GET',
    'appsecret= retry=false',
    'appsecret= elapsed=15ms',
    'appsecret= host=localhost:4303',
  ]) {
    for (const depth of [0, 1, 2] as const) {
      const wrapped = wrapAtDepth(safeEmptyKv, depth);
      const out = redactSensitive(wrapped, [], {});
      assert.equal(unwrapAtDepth(out, depth), safeEmptyKv, `안전 메타데이터 보존(${safeEmptyKv} d=${depth})`);
    }
  }

  // 3) [Nit R2-n1] 다중 직렬화(d1/d2/d3) 내 리터럴 백슬래시+n/t(`\\n`, `\\t`)가 포함된 시크릿 및 URL 쿼리 꼬리 잔류 0건 검증
  for (const depth of [1, 2, 3] as const) {
    const kvWithLiteralBs = wrapAtDepth(
      'appsecret=head\\nSYNTH_LITERAL_N_TAIL appkey=head\\tSYNTH_LITERAL_T_TAIL ok=1',
      depth,
    );
    const outKv = redactSensitive(kvWithLiteralBs, [], {});
    assert.equal(outKv.includes('SYNTH_LITERAL_N_TAIL'), false, `[R2-n1 kv d=${depth}] 리터럴 \\n 뒤 시크릿 잔류 금지`);
    assert.equal(outKv.includes('SYNTH_LITERAL_T_TAIL'), false, `[R2-n1 kv d=${depth}] 리터럴 \\t 뒤 시크릿 잔류 금지`);
    assert.equal(unwrapAtDepth(outKv, depth), 'appsecret=[REDACTED] appkey=[REDACTED] ok=1');

    const urlWithLiteralBs = wrapAtDepth(
      'https://openapi.example.test/uapi/check?token=head\\nSYNTH_QS_N_TAIL&b=head\\tSYNTH_QS_T_TAIL',
      depth,
    );
    const outUrl = redactSensitive(urlWithLiteralBs, [], {});
    assert.equal(outUrl.includes('SYNTH_QS_N_TAIL'), false, `[R2-n1 url d=${depth}] 쿼리 리터럴 \\n 꼬리 잔류 금지`);
    assert.equal(outUrl.includes('SYNTH_QS_T_TAIL'), false, `[R2-n1 url d=${depth}] 쿼리 리터럴 \\t 꼬리 잔류 금지`);
    assert.equal(unwrapAtDepth(outUrl, depth), 'https://openapi.example.test/uapi/check');
  }
});

test('#417-1: 평문(d0) 리터럴 \\n 뒤 값, 비인용 쉼표 구분(password: Abc=12,3xyz), 공백 분절(password: abc= defpw), 접미 패턴(acct_password=) 선형 O(N) 마스킹 및 비오탐 검증', () => {
  const wrapAtDepth = (base: string, depth: 0 | 1 | 2 | 3): string => {
    if (depth === 0) return base;
    if (depth === 1) return JSON.stringify({ msg: base });
    if (depth === 2) return JSON.stringify({ msg: JSON.stringify({ log: base }) });
    return JSON.stringify({ outer: JSON.stringify({ msg: JSON.stringify({ log: base }) }) });
  };

  const unwrapAtDepth = (input: string, depth: 0 | 1 | 2 | 3): string => {
    if (depth === 0) return input;
    const p1 = JSON.parse(input) as Record<string, string>;
    if (depth === 1) return p1.msg!;
    if (depth === 2) return (JSON.parse(p1.msg!) as { log: string }).log;
    const p2 = JSON.parse(p1.outer!) as { msg: string };
    return (JSON.parse(p2.msg) as { log: string }).log;
  };

  // 1) 평문(d0) 리터럴 \n·\r\n·\t 뒤/내부 시크릿 값 및 URL 쿼리 마스킹 (실제 개행 '\n' 다음 줄 보존 대조)
  const d0LiteralCases: Array<{
    name: string;
    raw: string;
    forbidden: string[];
    expected: string;
  }> = [
    {
      name: 'd0 비인용 값 내부 리터럴 \\n·\\t·\\r\\n 꼬리 제거',
      raw: 'appsecret=head\\nSYNTH_D0_N_TAIL appkey=head\\tSYNTH_D0_T_TAIL secret=head\\r\\nSYNTH_D0_RN_TAIL ok=1',
      forbidden: ['SYNTH_D0_N_TAIL', 'SYNTH_D0_T_TAIL', 'SYNTH_D0_RN_TAIL'],
      expected: 'appsecret=[REDACTED] appkey=[REDACTED] secret=[REDACTED] ok=1',
    },
    {
      name: 'd0 구분자 직후 리터럴 \\n 뒤 비인용·인용 시크릿 제거',
      raw: 'password:\\nSYNTH_D0_AFTER_NL token= \\r\\n"SYNTH_D0_QUOTED_NL" status=401',
      forbidden: ['SYNTH_D0_AFTER_NL', 'SYNTH_D0_QUOTED_NL'],
      expected: 'password=[REDACTED] token=[REDACTED] status=401',
    },
    {
      name: 'd0 빈 민감 키 뒤 리터럴 \\n + 후속 접미 민감 키 분리 마스킹',
      raw: 'appsecret=\\nacct_password=SYNTH_D0_NEXT_PW\\nnext_ok=1',
      forbidden: ['SYNTH_D0_NEXT_PW'],
      expected: 'appsecret=\\nacct_password=[REDACTED]',
    },
    {
      name: 'd0 URL 쿼리스트링 내 리터럴 \\n·\\t 꼬리 제거',
      raw: 'https://openapi.example.test/uapi/check?token=head\\nSYNTH_D0_QS_N&b=head\\tSYNTH_D0_QS_T',
      forbidden: ['SYNTH_D0_QS_N', 'SYNTH_D0_QS_T'],
      expected: 'https://openapi.example.test/uapi/check',
    },
    {
      name: 'd0 실제 개행(\\x0a) 뒤 다음 줄 일반 텍스트 보존',
      raw: 'acct_password=SYNTH_D0_LINE1\nnext_line=preserved',
      forbidden: ['SYNTH_D0_LINE1'],
      expected: 'acct_password=[REDACTED]\nnext_line=preserved',
    },
  ];

  for (const tc of d0LiteralCases) {
    const p1 = redactSensitive(tc.raw, [], {});
    const p2 = redactSensitive(p1, [], {});
    const p3 = redactSensitive(p2, [], {});
    for (const leak of tc.forbidden) {
      assert.equal(p1.includes(leak), false, `[d0 literal ${tc.name}] 누출 금지(${leak}): ${p1}`);
    }
    assert.equal(p1, tc.expected, `[d0 literal ${tc.name}] 기대 결과 불일치`);
    assert.equal(p2, p1, `[d0 literal ${tc.name}] 2패스 멱등성 불일치`);
    assert.equal(p3, p2, `[d0 literal ${tc.name}] 3패스 멱등성 불일치`);
  }

  // 2) 비인용 값 내 쉼표 구분(password: Abc=12,3xyz) + 공백 분절(password: abc= defpw) + 접미 패턴(acct_password=) d0~d3 전 깊이 검증
  const crossDepthCases: Array<{
    name: string;
    raw: string;
    forbidden: string[];
    expected: string;
  }> = [
    {
      name: '비인용 값 내 쉼표 구분 (password: Abc=12,3xyz)',
      raw: 'password: Abc=12,3xyz',
      forbidden: ['Abc', '12', '3xyz'],
      expected: 'password=[REDACTED]',
    },
    {
      name: '비인용 다중 쉼표·등호 혼합 시크릿 및 후속 필드 보존',
      raw: 'login failed password: Abc=12,p4ss,w0rd,xyz9 user=alice',
      forbidden: ['Abc', 'p4ss', 'w0rd', 'xyz9'],
      expected: 'login failed password=[REDACTED] user=alice',
    },
    {
      name: '쉼표 직후 공백 목록(, )·연속 민감 키(,acct_password=)·비민감 key=val/key:val(,user=bob,role:admin)·안전 메타데이터(,status=401) 분리 보존',
      raw: 'appkey=SYNTH_K1, acct_password=SYNTH_PW2,token=SYNTH_T3,user=bob,role:admin,status=401',
      forbidden: ['SYNTH_K1', 'SYNTH_PW2', 'SYNTH_T3'],
      expected:
        'appkey=[REDACTED], acct_password=[REDACTED],token=[REDACTED],user=bob,role:admin,status=401',
    },
    {
      name: '쉼표 직후 새 비민감 key=val(password=abc,user=bob) 및 값 내부 Base64 패딩 조각(,YWJjZA== / ,YWJjZGU=) 정밀 구분',
      raw: 'password=SYNTH_PW_A,user=bob | password: Abc=12,3xyz,user=charlie,next:1 | secret=part1,YWJjZA== | token=part1,YWJjZGU= ok=1',
      forbidden: ['SYNTH_PW_A', 'Abc', '3xyz', 'part1', 'YWJjZA==', 'YWJjZGU='],
      expected:
        'password=[REDACTED],user=bob | password=[REDACTED],user=charlie,next:1 | secret=[REDACTED] | token=[REDACTED] ok=1',
    },
    {
      name: '공백 분절 등호 꼬리 (password: abc= defpw)',
      raw: 'password: abc= defpw',
      forbidden: ['abc', 'defpw'],
      expected: 'password=[REDACTED]',
    },
    {
      name: '공백 분절 다중 연쇄·인용·쉼표 결합 (password: abc= "def,pw" / a= b= cpw) 및 후속 user=x 보존',
      raw: 'password: abc= defpw user=x | secret= lhs= "rhs_sec" status=401 | passwd: a= b= c,9pw',
      forbidden: ['abc', 'defpw', 'lhs', 'rhs_sec', 'c,9pw', '9pw'],
      expected: 'password=[REDACTED] user=x | secret=[REDACTED] status=401 | passwd=[REDACTED]',
    },
    {
      name: '공백 분절 뒤 메타데이터 키 모양 시크릿(password: abc= status=hunter2) Fail-Closed 및 실제 Base64 패딩 뒤 안전 메타데이터 보존',
      raw: 'password: abc= status=hunter2 | appsecret=YWJjZA== status=401 | token=YWJjZGU= from 10.0.0.1',
      forbidden: ['abc', 'hunter2', 'YWJjZA==', 'YWJjZGU='],
      expected: 'password=[REDACTED] | appsecret=[REDACTED] status=401 | token=[REDACTED] from 10.0.0.1',
    },
    {
      name: '평문 접미 민감 키 패턴 (acct_password= / acctPassword: / acct-password= / acct_passwd= / order_acct_pw= / dart_crtfc_key=)',
      raw: 'acct_password=SYNTH_APW1 acctPassword: SYNTH_APW2, acct-password="SYNTH_APW3" acct_passwd=SYNTH_APW4 order_acct_pw=SYNTH_OPW5 dart_crtfc_key=SYNTH_DCK6',
      forbidden: [
        'SYNTH_APW1',
        'SYNTH_APW2',
        'SYNTH_APW3',
        'SYNTH_APW4',
        'SYNTH_OPW5',
        'SYNTH_DCK6',
      ],
      expected:
        'acct_password=[REDACTED] acctPassword=[REDACTED], acct-password=[REDACTED] acct_passwd=[REDACTED] order_acct_pw=[REDACTED] dart_crtfc_key=[REDACTED]',
    },
    {
      name: '빈 민감 키 뒤 접미 민감 키 분리 마스킹 (appsecret= acct_password=... / appsecret= acct_password: ...)',
      raw: 'appsecret= acct_password=SYNTH_SEP_PW1 | appkey= custom_api_key: SYNTH_SEP_KEY2 status=200',
      forbidden: ['SYNTH_SEP_PW1', 'SYNTH_SEP_KEY2'],
      expected: 'appsecret= acct_password=[REDACTED] | appkey= custom_api_key=[REDACTED] status=200',
    },
  ];

  for (const tc of crossDepthCases) {
    for (const depth of [0, 1, 2, 3] as const) {
      const wrapped = wrapAtDepth(tc.raw, depth);
      const p1 = redactSensitive(wrapped, [], {});
      const p2 = redactSensitive(p1, [], {});
      const p3 = redactSensitive(p2, [], {});
      for (const leak of tc.forbidden) {
        assert.equal(
          p1.includes(leak),
          false,
          `[#417 ${tc.name} d=${depth}] 민감값 누출 금지(${leak}): ${p1}`,
        );
      }
      assert.equal(p2, p1, `[#417 ${tc.name} d=${depth}] 2패스 멱등성 불일치`);
      assert.equal(p3, p2, `[#417 ${tc.name} d=${depth}] 3패스 멱등성 불일치`);
      assert.equal(
        unwrapAtDepth(p1, depth),
        tc.expected,
        `[#417 ${tc.name} d=${depth}] 언래핑 결과 불일치`,
      );
    }
  }

  // 3) JSON / 이중 직렬화 JSON / 단일 따옴표 객체에서 접미 민감 키("acct_password", "userPassword", "order_acct_pw") 마스킹 및 비민감 키 보존
  const jsonSuffixInput = JSON.stringify({
    acct_password: 'SYNTH_JSON_ACCT_PW',
    userPassword: 'SYNTH_JSON_USER_PW',
    'acct-password': 'SYNTH_JSON_KEBAB_PW',
    order_acct_pw: 908172,
    nested: JSON.stringify({
      kis_acct_password: 'SYNTH_D2_ACCT_PW',
      dart_crtfc_key: 'SYNTH_D2_CRTFC',
      broker_app_secret: 'SYNTH_D2_APPSEC',
      requiresAuthorization: 'true',
      acct_type: '01',
      max_token: 4096,
      primary_key: 'id_1',
    }),
    requiresAuthorization: 'false',
    acct_status: 'ACTIVE',
  });
  const jsonSuffixOut = redactSensitive(jsonSuffixInput, [], {});
  for (const leak of [
    'SYNTH_JSON_ACCT_PW',
    'SYNTH_JSON_USER_PW',
    'SYNTH_JSON_KEBAB_PW',
    '908172',
    'SYNTH_D2_ACCT_PW',
    'SYNTH_D2_CRTFC',
    'SYNTH_D2_APPSEC',
  ]) {
    assert.equal(jsonSuffixOut.includes(leak), false, `JSON 접미 민감 키 누출 금지(${leak}): ${jsonSuffixOut}`);
  }
  const parsedOuter = JSON.parse(jsonSuffixOut) as Record<string, unknown>;
  assert.equal(parsedOuter.acct_password, '[REDACTED]');
  assert.equal(parsedOuter.userPassword, '[REDACTED]');
  assert.equal(parsedOuter['acct-password'], '[REDACTED]');
  assert.equal(parsedOuter.order_acct_pw, '[REDACTED]');
  assert.equal(parsedOuter.requiresAuthorization, 'false');
  assert.equal(parsedOuter.acct_status, 'ACTIVE');
  const parsedInner = JSON.parse(String(parsedOuter.nested)) as Record<string, unknown>;
  assert.equal(parsedInner.kis_acct_password, '[REDACTED]');
  assert.equal(parsedInner.dart_crtfc_key, '[REDACTED]');
  assert.equal(parsedInner.broker_app_secret, '[REDACTED]');
  assert.equal(parsedInner.requiresAuthorization, 'true');
  assert.equal(parsedInner.acct_type, '01');
  assert.equal(parsedInner.max_token, 4096);
  assert.equal(parsedInner.primary_key, 'id_1');

  const singleQuoteSuffix = redactSensitive(
    "{ 'acct_password': 'SYNTH_SQ_ACCT_PW', 'requires_authorization': 'yes' }",
    [],
    {},
  );
  assert.equal(singleQuoteSuffix.includes('SYNTH_SQ_ACCT_PW'), false);
  assert.ok(singleQuoteSuffix.includes("'requires_authorization': 'yes'"));

  // 비민감 평문 텍스트 무손상(오탐 0건) 및 R1-m1 d1/d2/d3 이스케이프 JSON 후속 키(\"next\":1) 구조 보존 확인
  const d1EscapedNextKey = '{"msg":"password=SYNTH_INLINE_PW,\\"next\\":1"}';
  const d1EscapedNextOut = redactSensitive(d1EscapedNextKey, [], {});
  assert.equal(d1EscapedNextOut, '{"msg":"password=[REDACTED],\\"next\\":1"}');
  assert.equal(
    (JSON.parse(d1EscapedNextOut) as { msg: string }).msg,
    'password=[REDACTED],"next":1',
  );

  const d2EscapedNextKey = JSON.stringify({
    outer: '{"msg":"password=SYNTH_D2_PW,\\"next\\":1,\\"acct_password\\":\\"SYNTH_D2_APW\\""}',
  });
  const d2EscapedNextOut = redactSensitive(d2EscapedNextKey, [], {});
  assert.equal(d2EscapedNextOut.includes('SYNTH_D2_PW'), false);
  assert.equal(d2EscapedNextOut.includes('SYNTH_D2_APW'), false);
  const d2ParsedInner = JSON.parse(
    (JSON.parse(d2EscapedNextOut) as { outer: string }).outer,
  ) as { msg: string };
  assert.equal(
    d2ParsedInner.msg,
    'password=[REDACTED],"next":1,"acct_password":"[REDACTED]"',
  );

  const d1TrailingLiteralBackslashAfterComma = JSON.stringify({
    msg: 'password=SYNTH_BS_PW,\\',
    next: 1,
  });
  const d1TrailingBsOut = redactSensitive(d1TrailingLiteralBackslashAfterComma, [], {});
  assert.equal(d1TrailingBsOut.includes('SYNTH_BS_PW'), false);
  assert.deepEqual(JSON.parse(d1TrailingBsOut), { msg: 'password=[REDACTED]', next: 1 });

  for (const safePlain of [
    'requiresAuthorization=true requires_authorization=false max_token=512 primary_key=ord_1 sort_key=date',
    'acct_type=01, acct_status=OK, crtfc_yn=Y, token_count=3, password_reset_required=false',
    'path\\\\nacct_password_notice_without_kv',
  ]) {
    assert.equal(redactSensitive(safePlain, [], {}), safePlain, `비민감 평문 오탐 금지: ${safePlain}`);
  }

  // #424-1: d0~d3 '=' 말미 닫는 작은따옴표("'password=YWJjZGU='") 보존 vs '=' 부착 작은따옴표("password=abc='SECRET'") 마스킹
  const eqSqD0 = "'password=YWJjZGU='";
  assert.equal(redactSensitive(eqSqD0, [], {}), "'password=[REDACTED]'");
  const eqSqD1 = JSON.stringify({ msg: eqSqD0, next: 1 });
  assert.deepEqual(JSON.parse(redactSensitive(eqSqD1, [], {})), { msg: "'password=[REDACTED]'", next: 1 });
  const eqSqD2 = JSON.stringify({ outer: eqSqD1 });
  assert.deepEqual(JSON.parse((JSON.parse(redactSensitive(eqSqD2, [], {})) as { outer: string }).outer), { msg: "'password=[REDACTED]'", next: 1 });
  const eqSqD3 = JSON.stringify({ l1: eqSqD2 });
  assert.deepEqual(JSON.parse((JSON.parse((JSON.parse(redactSensitive(eqSqD3, [], {})) as { l1: string }).l1) as { outer: string }).outer), { msg: "'password=[REDACTED]'", next: 1 });
  const attSqD3Out = redactSensitive(JSON.stringify({ l1: JSON.stringify({ outer: JSON.stringify({ msg: "password=abc='SYNTH_D3_ATT_SQ'", ok: 1 }) }) }), [], {});
  assert.equal(attSqD3Out.includes('SYNTH_D3_ATT_SQ'), false);
  assert.deepEqual(JSON.parse((JSON.parse((JSON.parse(attSqD3Out) as { l1: string }).l1) as { outer: string }).outer), { msg: 'password=[REDACTED]', ok: 1 });

  // #424-1 R2 회귀(Major 1 · Major 2): d1/d2 작은따옴표 내부 \"·\t·\":·\", 시크릿 마스킹 및 JSON.parse 무결성 검증
  for (const [label, rawJson, secretProbe, expectedParsed] of [
    ['d1_sq_inner_dq', JSON.stringify({ msg: "password='\"SYNTH_SECRET_99\"'" }), 'SYNTH_SECRET_99', { msg: 'password=[REDACTED]' }],
    ['d1_sq_kv_inner_dq', JSON.stringify({ msg: "'password': '\"SYNTH_SECRET_99\"'" }), 'SYNTH_SECRET_99', { msg: "'password':'[REDACTED]'" }],
    ['d1_bearer_sq_inner_dq', JSON.stringify({ auth: "Bearer '\"SYNTH_SECRET_99\"'" }), 'SYNTH_SECRET_99', { auth: 'Bearer [REDACTED]' }],
    ['d1_sq_tab_prefix', JSON.stringify({ msg: "password='\tSYNTH_SECRET_99'" }), 'SYNTH_SECRET_99', { msg: 'password=[REDACTED]' }],
    ['d1_sq_dq_colon_tail', JSON.stringify({ msg: "password='pre\":SYNTH_TAIL'" }), 'SYNTH_TAIL', { msg: 'password=[REDACTED]' }],
    ['d1_sq_dq_comma_tail', JSON.stringify({ msg: "password='pre\",SYNTH_TAIL'" }), 'SYNTH_TAIL', { msg: 'password=[REDACTED]' }],
    ['d1_eq_sq_closing_tab', JSON.stringify({ msg: "'password=YWJjZGU='\t", next: 1 }), 'YWJjZGU', { msg: "'password=[REDACTED]'\t", next: 1 }],
  ] as const) {
    const out = redactSensitive(rawJson, [], {});
    assert.equal(out.includes(secretProbe), false, `${label} 시크릿 노출 감지: ${out}`);
    assert.deepEqual(JSON.parse(out), expectedParsed, `${label} JSON 결과 불일치`);
  }
  const d2SqInnerDq = JSON.stringify({ outer: JSON.stringify({ msg: "password='\"SYNTH_SECRET_99\"'" }) });
  const d2SqInnerDqOut = redactSensitive(d2SqInnerDq, [], {});
  assert.equal(d2SqInnerDqOut.includes('SYNTH_SECRET_99'), false);
  assert.deepEqual(JSON.parse((JSON.parse(d2SqInnerDqOut) as { outer: string }).outer), { msg: 'password=[REDACTED]' });

  // #424-1 R3 회귀(Major 1 · Major 2): d2 bs=5(\\\\\")·bs=9 미닫힘 JSON 무결성, d2 내부 \\\"+구두점 시작/중간 시크릿 3경로 마스킹, d3 포화 경계 보존
  for (const [label, unclosedMsg] of [
    ['d2_bs5_unclosed', "password='SYNTH_UNCLOSED_PW\\"],
    ['d2_bs9_unclosed', "password='SYNTH_UNCLOSED_PW\\\\"],
    ['d2_bs5_only_slash', "password='\\"],
  ] as const) {
    const rawUnclosed = JSON.stringify({
      outer: JSON.stringify({ msg: unclosedMsg, ok: 1 }),
    });
    const outUnclosed = redactSensitive(rawUnclosed, [], {});
    assert.equal(outUnclosed.includes('SYNTH_UNCLOSED_PW'), false, `${label} 시크릿 노출`);
    assert.deepEqual(
      JSON.parse((JSON.parse(outUnclosed) as { outer: string }).outer),
      { msg: 'password=[REDACTED]', ok: 1 },
      `${label} 연쇄 JSON.parse 실패`,
    );
  }

  for (const [label, innerObj, secretProbe, expectedInner] of [
    ['d2_mid_dq_colon', { msg: "password='pre\":SYNTH_TAIL'", ok: 1 }, 'SYNTH_TAIL', { msg: 'password=[REDACTED]', ok: 1 }],
    ['d2_mid_dq_comma', { msg: "password='pre\",SYNTH_TAIL'", ok: 1 }, 'SYNTH_TAIL', { msg: 'password=[REDACTED]', ok: 1 }],
    ['d2_mid_dq_dq', { msg: "password='pre\"\"SYNTH_TAIL'", ok: 1 }, 'SYNTH_TAIL', { msg: 'password=[REDACTED]', ok: 1 }],
    ['d2_mid_dq_rbrace', { msg: "password='pre\"}SYNTH_TAIL'", ok: 1 }, 'SYNTH_TAIL', { msg: 'password=[REDACTED]', ok: 1 }],
    ['d2_mid_dq_rbracket', { msg: "password='pre\"]SYNTH_TAIL'", ok: 1 }, 'SYNTH_TAIL', { msg: 'password=[REDACTED]', ok: 1 }],
    ['d2_mid_dq_tab', { msg: "password='pre\"\tSYNTH_TAIL'", ok: 1 }, 'SYNTH_TAIL', { msg: 'password=[REDACTED]', ok: 1 }],
    ['d2_mid_dq_nl', { msg: "password='pre\"\nSYNTH_TAIL'", ok: 1 }, 'SYNTH_TAIL', { msg: 'password=[REDACTED]', ok: 1 }],
    ['d2_mid_csv_dq', { msg: "password='\"admin\",\"SYNTH_TAIL\"'", ok: 1 }, 'SYNTH_TAIL', { msg: 'password=[REDACTED]', ok: 1 }],
    ['d2_mid_pseudo_key', { msg: "password='pre\",\"k\":SYNTH_TAIL'", ok: 1 }, 'SYNTH_TAIL', { msg: 'password=[REDACTED]', ok: 1 }],
    ['d2_start_plain_dq_colon', { msg: "password='\":SYNTH_SECRET_99'" }, 'SYNTH_SECRET_99', { msg: 'password=[REDACTED]' }],
    ['d2_start_plain_dq_comma', { msg: "password='\",SYNTH_SECRET_99'" }, 'SYNTH_SECRET_99', { msg: 'password=[REDACTED]' }],
    ['d2_start_plain_dq_dq', { msg: "password='\"\"SYNTH_SECRET_99'" }, 'SYNTH_SECRET_99', { msg: 'password=[REDACTED]' }],
    ['d2_start_plain_dq_rbrace', { msg: "password='\"}SYNTH_SECRET_99'" }, 'SYNTH_SECRET_99', { msg: 'password=[REDACTED]' }],
    ['d2_start_plain_dq_rbracket', { msg: "password='\"]SYNTH_SECRET_99'" }, 'SYNTH_SECRET_99', { msg: 'password=[REDACTED]' }],
    ['d2_start_plain_dq_tab', { msg: "password='\"\tSYNTH_SECRET_99'" }, 'SYNTH_SECRET_99', { msg: 'password=[REDACTED]' }],
    ['d2_start_plain_dq_nl', { msg: "password='\"\nSYNTH_SECRET_99'" }, 'SYNTH_SECRET_99', { msg: 'password=[REDACTED]' }],
    ['d2_start_jsonkv_dq_colon', { msg: "'password': '\":SYNTH_SECRET_99'" }, 'SYNTH_SECRET_99', { msg: "'password':'[REDACTED]'" }],
    ['d2_start_jsonkv_dq_comma', { msg: "'password': '\",SYNTH_SECRET_99'" }, 'SYNTH_SECRET_99', { msg: "'password':'[REDACTED]'" }],
    ['d2_start_jsonkv_dq_dq', { msg: "'password': '\"\"SYNTH_SECRET_99'" }, 'SYNTH_SECRET_99', { msg: "'password':'[REDACTED]'" }],
    ['d2_start_jsonkv_dq_rbrace', { msg: "'password': '\"}SYNTH_SECRET_99'" }, 'SYNTH_SECRET_99', { msg: "'password':'[REDACTED]'" }],
    ['d2_start_jsonkv_dq_rbracket', { msg: "'password': '\"]SYNTH_SECRET_99'" }, 'SYNTH_SECRET_99', { msg: "'password':'[REDACTED]'" }],
    ['d2_start_bearer_dq_colon', { auth: "Bearer '\":SYNTH_SECRET_99'" }, 'SYNTH_SECRET_99', { auth: 'Bearer [REDACTED]' }],
    ['d2_start_bearer_dq_comma', { auth: "Bearer '\",SYNTH_SECRET_99'" }, 'SYNTH_SECRET_99', { auth: 'Bearer [REDACTED]' }],
    ['d2_start_bearer_dq_dq', { auth: "Bearer '\"\"SYNTH_SECRET_99'" }, 'SYNTH_SECRET_99', { auth: 'Bearer [REDACTED]' }],
    ['d2_start_bearer_dq_rbrace', { auth: "Bearer '\"}SYNTH_SECRET_99'" }, 'SYNTH_SECRET_99', { auth: 'Bearer [REDACTED]' }],
    ['d2_start_bearer_dq_rbracket', { auth: "Bearer '\"]SYNTH_SECRET_99'" }, 'SYNTH_SECRET_99', { auth: 'Bearer [REDACTED]' }],
  ] as const) {
    const rawD2 = JSON.stringify({ outer: JSON.stringify(innerObj) });
    const outD2 = redactSensitive(rawD2, [], {});
    assert.equal(outD2.includes(secretProbe), false, `${label} 시크릿 노출 감지: ${outD2}`);
    assert.deepEqual(
      JSON.parse((JSON.parse(outD2) as { outer: string }).outer),
      expectedInner,
      `${label} d2 JSON 파싱 불일치`,
    );
  }

  const eqSqD3LastOut = redactSensitive(
    JSON.stringify({ l1: JSON.stringify({ outer: JSON.stringify({ msg: "'password=YWJjZGU='" }) }) }),
    [],
    {},
  );
  assert.deepEqual(
    JSON.parse((JSON.parse((JSON.parse(eqSqD3LastOut) as { l1: string }).l1) as { outer: string }).outer),
    { msg: "'password=[REDACTED]'" },
  );
  const eqSqD3NestedArrOut = redactSensitive(
    JSON.stringify({
      l1: JSON.stringify({ outer: JSON.stringify({ arr: ["'password=YWJjZGU='"], next: 1 }) }),
    }),
    [],
    {},
  );
  assert.deepEqual(
    JSON.parse((JSON.parse((JSON.parse(eqSqD3NestedArrOut) as { l1: string }).l1) as { outer: string }).outer),
    { arr: ["'password=[REDACTED]'"], next: 1 },
  );
  const eqSqD3RootOut = redactSensitive(
    JSON.stringify(JSON.stringify(JSON.stringify("'password=YWJjZGU='"))),
    [],
    {},
  );
  assert.equal(
    JSON.parse(JSON.parse(JSON.parse(eqSqD3RootOut) as string) as string),
    "'password=[REDACTED]'",
  );
  const unclosedSqD3Out = redactSensitive(
    JSON.stringify({ l1: JSON.stringify({ outer: JSON.stringify({ msg: "password='SYNTH_D3_UNCLOSED", ok: 1 }) }) }),
    [],
    {},
  );
  assert.equal(unclosedSqD3Out.includes('SYNTH_D3_UNCLOSED'), false);
  assert.deepEqual(
    JSON.parse((JSON.parse((JSON.parse(unclosedSqD3Out) as { l1: string }).l1) as { outer: string }).outer),
    { msg: 'password=[REDACTED]', ok: 1 },
  );

  // 4) 적대적 접미 식별자·내장 쉼표·공백 분절 등호 16→64→128KiB O(N) 선형 시간 검증 (정규식 백트래킹 0건)
  const measureMedian5 = (fn: () => void): number => {
    for (let i = 0; i < 3; i += 1) fn();
    const samples: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const t0 = performance.now();
      fn();
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    return samples[2]!;
  };

  const MAX_LEN = 320 * 1024;
  const linearBenches: Array<{
    name: string;
    build: (n: number) => string;
    verify: (out: string) => void;
  }> = [
    {
      name: '대량 접두 식별자 + acct_password= 접미 패턴 (선행 와일드카드 미사용 O(N))',
      build: (n) =>
        `${'a'.repeat(Math.floor(n / 2))} ${'token_'.repeat(Math.floor(n / 16))}acct_password=SYNTH_BENCH_ACCT_PW`,
      verify: (out) => {
        assert.equal(out.includes('SYNTH_BENCH_ACCT_PW'), false);
        assert.ok(out.endsWith('acct_password=[REDACTED]'));
      },
    },
    {
      name: '비인용 값 내 대량 쉼표 연쇄 + 공백 분절 등호',
      build: (n) =>
        `password: ${'lhs= '.repeat(Math.floor(n / 20))}Abc=12,${'3xyz,p4ss,'.repeat(Math.floor(n / 20))}9SYNTH_BENCH_COMMA_TAIL ok=1`,
      verify: (out) => {
        assert.equal(out.includes('SYNTH_BENCH_COMMA_TAIL'), false);
        assert.equal(out, 'password=[REDACTED] ok=1');
      },
    },
    {
      name: '쉼표 직후 대량 비민감 key=val 목록 보존 + 말미 접미 민감 키 마스킹',
      build: (n) =>
        `password=SYNTH_BENCH_HEAD,${'user=bob,'.repeat(Math.floor(n / 10))}acct_password=SYNTH_BENCH_TAIL`,
      verify: (out) => {
        assert.equal(out.includes('SYNTH_BENCH_HEAD'), false);
        assert.equal(out.includes('SYNTH_BENCH_TAIL'), false);
        assert.ok(out.startsWith('password=[REDACTED],user=bob,'));
        assert.ok(out.endsWith(',acct_password=[REDACTED]'));
      },
    },
  ];

  for (const b of linearBenches) {
    const s16 = b.build(16_384);
    const s64 = b.build(65_536);
    const s128 = b.build(131_072);
    let out128 = '';
    const m16 = measureMedian5(() => {
      redactSensitive(s16, [], {}, MAX_LEN);
    });
    const m64 = measureMedian5(() => {
      redactSensitive(s64, [], {}, MAX_LEN);
    });
    const m128 = measureMedian5(() => {
      out128 = redactSensitive(s128, [], {}, MAX_LEN);
    });
    b.verify(out128);
    assert.ok(
      m128 < 500 && m128 < Math.max(50, m16 * 20) && m128 < Math.max(50, m64 * 5),
      `[${b.name}] 16→64→128KiB O(N) 선형성 초과(16KiB=${m16.toFixed(2)}ms, 64KiB=${m64.toFixed(2)}ms, 128KiB=${m128.toFixed(2)}ms)`,
    );
  }
});
