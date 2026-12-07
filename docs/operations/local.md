# 로컬 실행과 복구

Node 24와 npm을 사용한다. 프로젝트 루트에서 실행한다.

[Orca 개발 서버 실행 및 테스트 가이드](orca-dev-testing.md) · [1단계 로컬 상시 운영(`systemd --user`) 및 격리 개발(`dev:isolated`) 가이드](systemd-supervision.md)

```bash
npm ci
# 상시 운영 서버(4303/4304)가 실행 중일 때 충돌 없는 순수 DEMO 격리 개발(웹 4323 / API 4324):
npm run dev:isolated
# 상시 운영 서버가 없는 단독 개발 환경(웹 4303 / API 4304):
npm run dev
```

주소: http://127.0.0.1:4303/dashboard · 설계: http://127.0.0.1:4303/design . 서버는 4304에서 실행하고 웹의 `/api`를 프록시한다. 두 포트가 사용 중이면 기존 앱을 임의 종료하지 말고 해당 앱의 소유자를 확인한다. `Ctrl+C`로 이 실행의 웹·API 프로세스를 종료한다.

일반 개발 실행(`npm run dev`)은 환경변수에 KIS 4개 키가 모두 있으면 그대로 사용하고, 없으면 **Infisical Machine Identity(Universal Auth)**(`.secrets/infisical-dev.json` 또는 `INFISICAL_*` 환경변수)를 우선 조회하며 미설정 시 기존 **Infisical CLI** 로그인으로 `dev /kis`를 조회해 API 서버에 전달한다. 웹 개발 서버의 환경에서는 `KIS_*`·`INFISICAL_*` 변수를 제거하며 API 서버에서도 `INFISICAL_*` 변수를 제거한다. 일부만 환경에 있으면 저장된 값과 일치할 때만 나머지를 채운다. 단계별 설정·검증·복구 절차는 [KIS 자동 주입 가이드](kis-auto-injection.md)를 참고한다.

인증 설정 오류·CLI 세션 만료·권한이나 설정 충돌로 조회에 실패해도 로컬 데모는 열린다. 터미널 안내에 따라 복구한 뒤 개발 서버를 다시 시작하고 `/settings`에서 필수 설정 상태를 확인한다.

비밀 변수는 `KIS_APP_KEY`, `KIS_APP_SECRET`, `KIS_CANO`, `KIS_ACNT_PRDT_CD`다. `.env.example`은 이름만 문서화하며 앱은 평문 .env를 자동 로드하지 않는다. 실제 조회 검사만 별도로 실행하려면 아래 명령을 사용한다. 계좌 잔고 금액·키·토큰을 출력하지 않는다.

```bash
infisical secrets-manager run --env dev --path /kis -- node --import tsx scripts/check-kis.ts
```

빌드한 앱과 API를 한 서버로 실행할 수도 있다.

```bash
npm run build
infisical secrets-manager run --env dev --path /kis -- npm start
```

이 경우 주소는 http://127.0.0.1:4304/dashboard 이다. 외부 배포·원격 공개·자동 시작 서비스는 구성하지 않았다.

## 사용 순서

1. 설계실의 전체 설계 → 화면별 상세 → 주문 흐름을 읽는다.
2. 데모 트레이딩에서 종목·지정가·수량을 확인하고 접수한다.
3. 주문·체결의 다음 데모 봉 또는 전략 스튜디오의 자동 재생으로 체결 조건을 평가한다.
4. 전략을 저장하고 시작한 다음 자동 재생을 켠다. 이벤트에서 주문 이유와 차단 이유를 확인한다.
5. KIS 모의 매매에서는 먼저 시세·일봉과 계좌·주문을 조회한다. 로컬 데모 주문과 구분한다.
6. KIS 지정가 주문은 별도 확인창에서 모의 서버 전송을 확인한다. 실제 체결은 계좌·주문 조회로 대조한다. 정정·취소는 현재 KIS 모의 앱에서 처리한다.

## 장후 시세 동기화

평일 거래일 장후 마스터와 우선 종목 일봉을 모을 때는 실행 중인 4304의 단일 API를 사용한다. 먼저 `GET http://127.0.0.1:4304/api/state`로 API 응답을 확인한다.

```bash
curl -fsS --max-time 5 -o /dev/null http://127.0.0.1:4304/api/state &&
curl -sS -i -X POST http://127.0.0.1:4304/api/data/sync \
  -H 'X-Workbench: local' \
  -H 'Content-Type: application/json' \
  --data '{"trigger":"post_close","limit":30,"includeMaster":true}'
```

상태 조회가 성공한 뒤 POST를 실행한다. 수동 동기화는 본문의 `"trigger":"manual"`을 사용한다. 두 방식 모두 `targetDate`를 생략하면 오늘(KST)이 대상이다. 당일 수집은 거래일 마감 10분 뒤부터 허용한다. 정규장은 **15:40 KST**, 수능일은 **16:40 KST**부터다. 특별 세션에 필요한 공지를 확인할 수 없으면 당일 수집을 건너뛴다.

`202 Accepted`를 받으면 `runId`를 기록하고 아래 GET의 `active`와 `runs`에서 완료를 확인한다. `deduplicated: true`는 이미 진행 중인 동기화에 합류한 경우다. `200 OK`와 `status: skipped`를 받으면 `reasonCode`를 확인한다. 결과를 공유할 때는 **우선 범위 수집 기준(범위 밖 미검증)**을 함께 표시한다.

```bash
curl -fsS 'http://127.0.0.1:4304/api/data/sync?limit=5'
```

| 사유 코드 | 판별과 대응 |
| --- | --- |
| `4304_DOWN` | `GET /api/state`가 연결 거부 또는 타임아웃이면 호출자가 동기화를 건너뛰고 누락을 보고한다. 4304를 자동 기동하거나 재시작하지 않는다. 별도 프로세스에서 `.local/workspace.sqlite`를 직접 열지 않는다. |
| `KIS_UNCONFIGURED` | `connection.configured === false`일 때만 미주입으로 판정한다. 마스터와 일봉을 모두 건너뛰고 `market_sync_runs`에 `status='skipped'`, `master_refreshed=0`으로 기록한다. 잔고 조회 후 60초가 지나 `connected === false` 또는 `status.phase === 'stale'`이 되어도 `configured`로 주입 여부를 확인한다. [KIS 자동 주입 가이드](kis-auto-injection.md) |
| `DEDICATED_RUN_ACTIVE` | `approval \|\| contract` 전용 실행이 활성 상태면 `409 Conflict`로 차단한다. 전용 원장 보호를 위해 `market_sync_runs`에 기록하지 않는다. 다른 수집 실행과 충돌하면 `409 COLLECTION_ACTIVE`를 반환하므로 기존 작업 종료 후 다시 확인한다. |
| `BEFORE_CLOSE_BUFFER` | 오늘이 비거래일이거나 마감 후 10분이 지나기 전에 당일 수집을 요청하면 `status='skipped'`, `master_refreshed=0`으로 기록한다. 특별 세션 공지 미확인도 같은 코드로 기록한다. 거래일의 허용 시각부터 호출한다. |

스킵 또는 실패를 보고할 때는 대상일(KST), 사유 코드, 확인 내용과 다음 행동을 남긴다. 비밀값·계좌번호·잔고 금액은 출력하지 않는다. 조회는 KIS 모의 환경을 유지한다. 평일 장후 자동 실행 등록은 수동 1회 실증 후 별도 소유자 승인을 받는다. [설계와 운영 정책](../plans/212-market-data-sync.md)

### 익일 08:30 KST 장전 점검

1. `GET /api/data/sync?limit=5`의 `runs`에서 `targetDate`가 직전 KRX 거래일이고 `trigger`가 `post_close`인 최근 기록을 찾는다.
2. `succeeded`면 수집 성공을 기록하고 달력 검증 여부도 확인한다. 이력이 없으면 장후 기록 미확인으로 보고하고, 호출자 로그를 대조해 미실행이나 차단 사유를 확인한다. `skipped`·`partial`·`interrupted`·`failed`는 장전 브리핑 상단에 상태와 `reasonCode`를 보고한다. `running`은 진행 중으로 기록한다.
3. 장전 보고에는 **우선 범위 수집 기준(범위 밖 미검증)**을 함께 표시한다.

## 저장·중지·복구

DB는 `.local/workspace.sqlite`다. 주문·관심목록·전략·일지·한도와 KIS 주문 원장을 보관한다. 백업은 앱을 정상 종료한 후 `.local` 전체를 별도 안전한 위치에 복사한다. 실행 중 SQLite 파일 하나만 복사하면 WAL의 최신 변경을 놓칠 수 있다. 저장된 개인정보·거래 기록을 Git에 추가하지 않는다.

긴급정지는 신규 주문과 데모 전략·재생을 정지한다. 이미 증권사로 전송한 요청을 취소하지 않는다. 재시작하면 데모 전략/재생은 정지하며, KIS 전송 중 기록은 응답 불명으로 복구된다. 응답 불명에서는 주문을 반복하지 않는다. KIS 모의 앱에서 주문을 확인하고 원장·주문번호를 대조해야 한다. 번호 없는 불명 주문의 자동 해제는 제공하지 않는다.

## 검사

```bash
npm test
npm run build
npx playwright install chromium
npm run test:e2e
```

브라우저 검사는 별도 4314 포트, 메모리 DB, 빈 KIS 자격증명을 사용한다. 사용자 DB나 실제 계좌에 주문하지 않는다. 테스트 결과와 실제 KIS 확인은 [검증 기록](../verification/2026-11-14.md)을 따른다.

### 지난 KIS 실행 원장

주문·체결의 **KIS 모의 원장**은 현재 실행 폴더의 원장을, **지난 KIS 실행 기록**은 연결한 원장들을 읽는다. 행마다 출처와 주문별 KIS 확인 시각(KST)을 표시한다. 원장의 저장된 증권사 대조 근거가 없으면 ‘미확인’이다. 상단의 로컬 읽기 시각은 이번 화면 조회 시각이다.

일반 원장에서 ‘다음 실행 고정’으로 만든 원장은 해당 원장의 고정 이력으로 자동 연결한다. 이전 버전이나 다른 일반 원장에서 만든 과거 실행은 현재 DB 파일명 뒤에 `.history.json`을 붙인 로컬 파일로 등록할 수 있다. 예를 들어 `.local/workspace.sqlite.history.json`에 다음처럼 현재 DB 폴더 아래의 상대 경로를 적는다.

```json
[{"label":"지난 모의 실행","file":"runs/example/run.sqlite"}]
```

목록은 열 때마다 다시 읽는다. 실행 원본만 등록하고 같은 원장을 복제한 백업은 제외한다. 읽을 수 없는 출처는 화면에 따로 표시한다. 이 목록은 계좌 전체 거래내역이 아니며, 열어도 KIS 조회나 주문이 전송되지 않는다.
