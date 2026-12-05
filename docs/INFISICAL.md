# Infisical 연결과 운영

이 프로젝트의 비밀 키·인증서·권한 접근 기본 플랫폼은 **Infisical**이다.
클라우드·온프레미스·AI 인프라에 같은 원칙을 적용한다. 생성된 설정은 연결 전 상태다.
`gon-workflow ready`는 GitHub 구성만 확인하며 Infisical 인증·접근 성공을 뜻하지 않는다.

## 프로젝트 연결

1. 사용할 Infisical Cloud 또는 자체 호스팅 인스턴스와 프로젝트를 정한다.
2. [공식 설치 안내](https://infisical.com/docs/cli/overview)로 CLI 0.44.8 이상을 설치한다.
3. `.infisical.yaml`의 `project-id`를 실제 프로젝트 ID로 바꾼다.
   `general.domain`은 US Cloud 기본 주소이며 EU Cloud 또는 자체 호스팅이면 해당 HTTPS 주소로 바꾼다.
4. 해당 인스턴스에 `infisical login --domain https://YOUR_INFISICAL_HOST`로 로그인한다.
   로그인은 사용자가 안전한 인증 화면에서 수행한다. 토큰·비밀번호를 대화나 명령 인수에 입력하지 않는다.

프로젝트 ID와 주소는 비밀값이 아니므로 설정 파일을 커밋할 수 있다.
설정 파일에는 비밀값을 넣지 않는다. 기존 `.infisical.json`은 계속 사용하며 YAML을 덧씌우지 않는다.
JSON에서는 `workspaceId`·`domain`·`defaultEnvironment`를 지정한다. 두 파일이 있으면 YAML이 우선하므로 사용할 파일을 확인한다.
`start` 재실행은 사용자 설정을 보존한다. 이미 설정이 있으면 `infisical init`으로 초기화하지 않는다.
두 설정 파일이 모두 없으면 다음 `start`가 기본 YAML을 다시 생성한다.
기존 Git ignore 규칙이 YAML을 제외하면 게시가 중단된다. 비밀값이 없는 설정인지 검토한 뒤 예외를 추가한다.
YAML의 환경·경로 키와 파일 우선순위는 [공식 설정 문서](https://infisical.com/docs/cli/project-config)를 따른다.

## 앱과 AI 실행

API 키·DB 비밀번호·모델 제공자 키는 Secrets Management에 저장한다.
`dev`·`staging`·`prod`를 분리하고 사람·CI·앱·AI 작업마다 필요한 프로젝트·환경·경로만 허용한다.
기본 환경은 `dev`다. 브랜치 이름으로 운영 비밀값을 자동 선택하지 않는다.

이 프로젝트의 개발 서버는 아래 명령으로 dev 환경의 KIS 모의 계좌 설정을 자동 조회한다.

```bash
npm run dev
```

### 로컬 무인 자동 인증 (Machine Identity · Universal Auth)

단계별 설정·적용 확인·오류 복구 절차는 [KIS 자동 주입 가이드](operations/kis-auto-injection.md)에서 한눈에 볼 수 있다.

사람 계정(`infisical login`)의 CLI 세션 만료 없이 재기동 시 자동으로 KIS 모의 키를 불러오려면 Infisical의 **Machine Identity (Universal Auth)**를 사용한다.

1. [Infisical 대시보드](https://app.infisical.com)에서 조직(`Organization`) → **Access Control** → **Machine Identities** → **Create Identity**로 전용 Identity를 만든다.
2. **Authentication Method**에서 **Universal Auth**를 추가하고 `Client ID`와 `Client Secret`을 발급받는다. 기본 Access Token TTL(30일) 대신 **Access Token TTL 단축(예: 300~600초)**, **Access Token Num Uses** 제한, **Client Secret Trusted IPs** 설정을 권장한다.
3. 프로젝트(`5fdf34cd-9a4e-4992-a82f-1472fb0a61b5`)의 **Access Control → Machine Identities**에서 해당 Identity를 추가하고, **`dev` 환경 `/kis` 경로 읽기 권한만** 부여한다(실전·타 환경·쓰기 권한 금지).
4. 프로젝트 폴더의 Git 제외 경로 `.secrets/infisical-dev.json`에 권한 `0700`/`0600`으로 저장한다(또는 `INFISICAL_CLIENT_ID`, `INFISICAL_CLIENT_SECRET`, `INFISICAL_PROJECT_ID` 환경변수 사용):

```bash
mkdir -m 700 -p .secrets
cat <<'EOF' > .secrets/infisical-dev.json
{
  "clientId": "<CLIENT_ID>",
  "clientSecret": "<CLIENT_SECRET>",
  "projectId": "5fdf34cd-9a4e-4992-a82f-1472fb0a61b5",
  "domain": "https://app.infisical.com"
}
EOF
chmod 600 .secrets/infisical-dev.json
```

`npm run dev`는 기동 시 `POST https://app.infisical.com/api/v1/auth/universal-auth/login`으로 Access Token을 메모리에만 발급받아 `GET /api/v4/secrets`(구버전 서버는 `/api/v3/secrets/raw` 폴백)에서 KIS 4개 키를 읽어 API 자식 프로세스에만 주입하며, 웹 프로세스 및 모든 자식 프로세스에서는 `INFISICAL_*` 변수를 제거한다. 심볼릭 링크·권한 과다(`0600`/`0700` 위반)·평문 `http://` 주소는 거부하며, [vite.config.ts](../vite.config.ts)의 `server.fs.deny`로 `.secrets/**`·`.local/**`의 개발 서버 HTTP 노출을 차단한다.

일반 `npm run dev`에서 KIS 4개가 이미 셸에 있으면 조회를 생략한다. KIS 주입에 성공하면 기존 셸의 `OPENDART_API_KEY`를 보존하고, 머신 인증의 `dev /kis` 응답(Secret Import 포함)에 유효한 키가 있으면 함께 적용한다. 키가 비어 있으면 같은 인증 방식으로 공용 프로젝트 `890430d6-ff44-4317-9d91-64d912e0d67a`의 `dev /stock`을 조회한다. 다른 위치는 `INFISICAL_STOCK_PROJECT_ID`와 `INFISICAL_STOCK_PATH`로 각각 지정한다. 머신 인증에서 이 추가 조회는 Universal Auth 로그인을 한 번 더 수행한다. 직접 조회하려면 Machine Identity에 해당 경로 읽기 권한을 부여한다. 선택 키는 API 서버에만 전달하며, 조회 실패 시 경고 없이 KIS 기동을 계속한다. 키가 없으면 공시는 RSS로 수집한다.

2026-11-27 수동 실키 호출로 OpenDART `list.json`에서 상장사 공시 285건을 5페이지에 걸쳐 수집했고 페이지 상한을 `dartGaps`에 기록했다. 자동 주입은 모의 전송으로 검증했으며 운영 자동 주입은 미측정이다. [이슈 #256](https://github.com/krdn/gon-stock03/issues/256)

머신 인증 설정이 없으면 기존 `infisical` CLI 조회로 폴백하며, 대화형 터미널에서 CLI 응답 시간 초과(`ETIMEDOUT`)가 감지되면 자동으로 `infisical login --domain ...`을 실행해 로그인 완료 후 재조회한다. `--realtime`(`npm run dev:realtime`) 및 `npm run dev:morning`은 기존 `infisical secrets-manager run --env dev --path /kis` 경로를 유지하며 `.secrets/infisical-dev.json` 자동 주입 범위 밖이다.

서버·컨테이너·Kubernetes에서는 지원되는 workload identity/OIDC와 Agent·SDK·Operator 중 해당 배포 방식을 사용한다.
머신 인증은 설정 파일의 프로젝트 선택에 의존하지 않고 `INFISICAL_PROJECT_ID` 또는 `--projectId`를 지정한다.
장기 공유 토큰 대신 짧은 수명의 인증과 최소 권한을 사용한다.
비밀값을 AI 프롬프트·이슈·로그·이미지 빌드 인수에 복사하지 않는다. `.env.example`에는 이름과 빈 값만 쓴다.
인증 실패는 실패로 처리하며 운영 비밀값이나 로컬 평문 파일로 자동 대체하지 않는다.

## GitHub Actions

배포 작업은 [Infisical OIDC 연결 절차](https://infisical.com/docs/integrations/cicd/githubactions)를 따른다.
Infisical에 전용 machine identity를 만들고 필요한 환경·경로의 읽기 권한만 부여한다.
신뢰 조건은 실제 저장소의 subject와 audience 및 브랜치 또는 보호된 GitHub Environment로 제한한다.
저장소 생성 시점에 따라 subject 형식이 다르므로 이름만으로 추측하지 않는다. 전체 저장소 wildcard를 기본으로 사용하지 않는다.

앱의 배포 workflow에 다음 값을 지정한다. 기본 구성 CI에는 비밀값을 주입하지 않는다.

| 항목 | 설정 |
| --- | --- |
| job permissions | `contents: read`, `id-token: write` |
| action | `Infisical/secrets-action`의 검토한 전체 commit SHA |
| `method` | `oidc` |
| `identity-id`, `project-slug` | 해당 identity ID와 프로젝트 slug; GitHub Variables에 저장 가능 |
| `domain` | 연결한 Infisical HTTPS 주소 |
| `env-slug`, `secret-path` | 해당 job에 허용한 환경과 경로 |

비밀값이 필요한 신뢰된 job에만 주입한다. 외부 PR 코드와 `pull_request_target`에서 비밀값을 사용하지 않는다.
OIDC를 쓸 수 없는 환경의 대체 인증은 별도로 결정하고 자격증명 보관·회전 방법을 기록한다.

CI는 npm 레지스트리에서 고정 버전 CLI를 받아 `npm ci` 전에 작업 트리와 최근 20개 커밋을 마스킹 검사한다. 스캔에는 인증 토큰이 필요 없다.
커밋·PR 전에 로컬에서 스테이징 전 변경분은 `infisical scan git-changes --redact`, 작업 트리 전체는 `infisical scan --no-git --redact`로 검사한다.

## 인증서와 권한 접근

| 대상 | 기본 기능과 프로젝트별 설정 |
| --- | --- |
| TLS/mTLS 인증서 | [Certificate Management](https://infisical.com/docs/documentation/platform/pki/overview): CA·발급 정책·유효기간·갱신과 배포 대상 |
| 서버·DB·클러스터·클라우드 접근 | [PAM](https://infisical.com/docs/documentation/platform/pam/overview): Gateway·대상 계정·접근 역할·승인·세션 기록 |
| AI 에이전트 | 작업별 identity와 필요한 PAM 대상만 허용하고 작업 종료 시 접근 회수 |

이 CLI 설정 파일은 인증서 발급이나 PAM 구성을 자동 활성화하지 않는다.
기능별 인프라·플랜 가용성을 확인하고 필요한 대상만 연결한다.
인증서 개인키와 자격증명은 저장소에 넣지 않는다. 불가피한 로컬 파일은 `.secrets/`에 제한된 권한으로 보관한다.
기존 `.gitignore`는 자동 수정하지 않으므로 `.env*`·개인키·`.secrets/` 제외 여부를 확인한다.
이미 추적 중인 파일은 ignore로 보호되지 않는다. 유출된 값은 회전하고 이력을 별도로 정리한다.

## 연결 검증

대상 인스턴스·프로젝트·환경·권한을 확정한 후 실제 주입과 앱 요청 성공을 확인한다.
값을 출력하지 않고 필수 환경변수의 존재와 앱 동작만 검사한다. 허용하지 않은 환경의 접근 거부도 확인한다.
인증서는 발급·갱신·적용 결과, PAM은 실제 접속·권한 제한·세션 기록을 각각 확인한다.
이슈와 작업 파일에 검증 대상·시각·결과만 남기며 비밀값과 토큰은 남기지 않는다.

## 연결·설정 화면

이 앱은 `dev /kis`의 `KIS_APP_KEY`, `KIS_APP_SECRET`, `KIS_CANO`, `KIS_ACNT_PRDT_CD`를 사용한다. 모의 전용 키, 계좌번호 앞 8자리와 상품코드 2자리를 등록한다. 다음 명령으로 주입하고 `/settings`에서 모의 잔고를 조회한다.

```bash
npm run dev
```

화면은 필수 값 존재·계좌 형식, 토큰 발급 응답, 잔고 전체 페이지 응답을 구분한다. 필수 값 존재는 주입 출처나 Infisical 로그인·권한 성공을 증명하지 않는다. 키가 바뀌면 서버를 다시 실행한다. 일반 개발 실행에서 주입이 실패하면 터미널에 복구 안내를 표시하고 로컬 데모를 시작한다.

Infisical 로그인 만료는 실제 터미널의 안전한 인증 화면에서 갱신한다. 권한 거부는 프로젝트·`dev`·`/kis`의 읽기 권한을 확인한다. 이 오류들은 서버 시작 전 발생할 수 있어 화면에서 직접 감지하지 못한다. 평문 파일로 대체하지 않는다.

KIS 인증 만료는 4레인 우선순위 큐(`P0 > P1 > P2 > P3`) 외부의 전용 `/oauth2/tokenP` 경로를 통해 화이트리스트 읽기 전용 GET 8종 재조회 시 업무 GET과 별도로 최대 1회 갱신(발급 시도 간 단조 시각 1분 대기)하며, 업무 GET 요청 자체는 초기 1회 + 인증 만료 갱신 후 재조회 최대 1회 + 일시 오류(`HTTP 500/502/503`·`EGW00201`) 지터 백오프(`600~1000ms`) 재시도 최대 1회를 합쳐 업무 GET 시도 상한(`MAX_TOTAL_READ_ATTEMPTS=3`)을 넘지 않고 빈 캐시 최초 발급과 만료 갱신 `tokenP`를 모두 포함한 단일 호출 합산 HTTP 전송 최대 4회(`MAX_TOTAL_READ_HTTP_TRANSMISSIONS=4`) 예산도 엄격히 준수한다(`HTTP 429`·비화이트리스트 GET·네트워크/타임아웃·모든 `POST`는 재시도·토큰 갱신 모두 0회, `EGW00201` 동적 쿨다운 단계 증가·상한·단조 시각 TTL·점진 감쇠 적용). 동일 호스트의 메인 서버·`vts-runner`·`check-kis` 프로세스 간에는 `${XDG_STATE_HOME || ~/.local/state}/gon-stock03/kis-ipc`(`GON_STOCK_KIS_IPC_DIR` 오버라이드 가능, 디렉터리 `0700`) 하위 `0600` 원자적 토큰 캐시 파일과 SQLite WAL(`kis-ipc.sqlite`, `PRAGMA busy_timeout = 0` 논블로킹 재시도)을 통해 토큰 재사용·CAS 무효화·`EGW00133` 배타 발급 잠금·`EGW00201` 공유 쿨다운·`P0`/`P1` 예약 슬롯을 공유하며, `KIS_APP_KEY`·`KIS_APP_SECRET`·액세스 토큰 원문은 파일명·SQLite 행·오류·로그 어디에도 저장·노출하지 않는다(토큰 캐시 파일 손상·권한 위반 시 인메모리 폴백, IPC SQLite 손상·잠금 타임아웃 시 `P1`~`P3`는 `KisNotSent` Fail-Closed 차단 및 `P0` 긴급 보호청산·취소만 로컬 1.1초 pacing 큐로 제한적 폴백). 화면의 토큰 재확인 시각은 발급 응답의 유효기간에서 기존 60초 여유를 뺀 값이다. 호출제한·네트워크·권한·응답 계약 오류에는 각각 복구 안내를 표시한다. 실제 증거와 미검증 범위는 [#8 작업 기록](tasks/8-connection-settings.md)에 남긴다.

## WebSocket 접속키 자동 발급

접속키를 복사하지 않으려면 기존 인증값에 `KIS_HTS_ID`와 `KIS_WS_SESSION`을 추가한다. `dev /kis`에 저장한다. 세션은 다음 형태다. 날짜는 실제 거래일로 바꾸고 개장 여부와 시간을 확인한 뒤 `verified: true`를 지정한다. 앱은 휴일을 자동 조회하지 않는다.

```json
{"date":"2026-11-18","open":"09:00","close":"15:30","verified":true}
```

기존 실행을 종료하고 동일한 원장·승인 환경을 유지할 때 다음 명령을 사용한다. 이미 실행 중인 서버에 설정이 자동 반영되지는 않는다.

```bash
infisical secrets-manager run --env dev --path /kis -- npm run dev:realtime
```

이 명령은 [공식 인증 경로](https://github.com/koreainvestment/open-trading-api/blob/main/examples_user/kis_auth.py)의 모의 `/oauth2/Approval`에 한 번 요청한다. 기존 앱키와 `secretkey`를 사용하고 15초 제한을 적용한다. 발급 실패나 잘못된 설정에서는 앱을 시작하지 않는다. 응답 원문은 출력하지 않는다.

발급된 키는 서버 자식 프로세스의 `KIS_WS_APPROVAL_KEY`로만 전달한다. 파일·Infisical에 저장하거나 웹 개발 서버에 전달하지 않는다. 기존에 같은 이름의 키를 주입했어도 명시 실행에서는 새 발급값으로 대체한다. 일반 `npm run dev`에서는 WebSocket 접속키를 발급하지 않는다.

발급 성공은 실제 구독 성공이 아니다. 앱은 자동 구독·거래를 시작하지 않는다. 거래일·시간창·긴급정지 등 기존 시작 조건을 만족해야 한다. 접속키 자동 갱신은 없으며, 만료되면 이 명령 전체를 종료하고 다시 실행한다. 개발 서버의 파일 감지 재시작만으로 새 키가 발급되지는 않는다. 재시작 시 기존 원장과 승인 설정을 보존한다.
