# `systemd` 프로세스 감독 · SQLite 온라인 백업 · 단방향 P0 알림 · `protective_only` 운영 가이드

본 문서는 `gon-stock03` 모의매매 워크벤치의 장기 무인 운용(Phase 1-A, `#344`)을 위한 프로덕션 기동(`npm start`), `systemd` 감독 템플릿, 일일 SQLite 온라인 백업·복원 리허설, 단방향 P0 외부 웹훅 알림 및 조건부 보호 전용 재개(`protectiveResumeOnRestart`) 절차를 안내합니다.

---

## 1. 프로덕션 의존성 및 루프백 바인딩 원칙

1. **`tsx` 프로덕션 의존성 포함**:
   - `tsx`가 `package.json`의 `dependencies`에 포함되어 있으므로 `npm ci --omit=dev` 환경에서도 `npm run build` 산출물(`dist/`)과 함께 `npm start`(`node --import tsx server/index.ts`)가 단독 기동됩니다.
2. **`127.0.0.1` 루프백 전용 노출**:
   - 서버는 어떠한 경우에도 `0.0.0.0`에 직접 바인딩하지 않으며 `HOST=127.0.0.1`(기본 포트 `4304`)만 허용합니다.
   - 외부/사설망 접속이 필요한 경우 반드시 호스트 앞단의 Reverse Proxy(Nginx, Caddy 등)에서 TLS·인증을 종단하고 `127.0.0.1:4304`로 프록시해야 합니다.
3. **Graceful Shutdown (`SIGTERM` / `SIGINT`)**:
   - 종료 시그널 수신 시 신규 HTTP 연결 수락 중단 → 자율 모의매매(`PaperAutopilot`) 타이머·실시간 WS 세션·보류 영속화 정리 → 단방향 P0 알림 큐 짧은 타임아웃(최대 2초) 플러시 → 계좌 배타 Lease 해제 및 SQLite 연결 종료 순서로 정리한 뒤 `exit 0`으로 종료됩니다.

---

## 2. `0600` 환경변수 파일 구성

시크릿(KIS 모의투자 앱키·시크릿·계좌번호, 단방향 알림 웹훅 URL)은 유닛 파일에 평문 기재하지 않고 `0600` 권한의 환경파일(`/etc/gon-stock03/gon-stock03.env`)로 분리합니다.

```bash
# 1. 환경파일 디렉터리 및 0600 권한 파일 생성 (비루트 서비스 계정 gon 기준)
sudo install -d -m 0750 -o root -g gon /etc/gon-stock03
sudo install -m 0600 -o gon -g gon /dev/null /etc/gon-stock03/gon-stock03.env

# 2. 데이터·백업 분리 디렉터리 및 호스트 전역 계좌 Lease 디렉터리 생성 (0700 권한)
install -d -m 0700 /home/gon/llm-projects/gon-stock03/data
install -d -m 0700 /home/gon/llm-projects/gon-stock03/backups
install -d -m 0700 /home/gon/.local/state/gon-stock03/account-leases
```

`/etc/gon-stock03/gon-stock03.env` 예시(Infisical 렌더링 권장):

```dotenv
# 한국투자증권(KIS) 모의투자 자격증명
KIS_APP_KEY=<INFISICAL_INJECTED_PAPER_APP_KEY>
KIS_APP_SECRET=<INFISICAL_INJECTED_PAPER_APP_SECRET>
KIS_CANO=<8자리_모의계좌번호>
KIS_ACNT_PRDT_CD=01
KIS_HTS_ID=<선택_실시간WS용_HTS_ID>

# 단방향 P0 외부 웹훅 알림 (반드시 https: 스킴 전용)
GON_STOCK_ALERT_WEBHOOK_URL=https://hooks.slack.com/services/REDACTED/REDACTED/REDACTED
GON_STOCK_ALERT_WEBHOOK_FORMAT=auto
GON_STOCK_ALERT_COOLDOWN_MS=60000
```

권한 점검:

```bash
stat -c '%a %U:%G %n' /etc/gon-stock03/gon-stock03.env
# 기대 출력: 600 gon:gon /etc/gon-stock03/gon-stock03.env
```

---

## 3. `systemd` 유닛 및 백업 타이머 설치·운영

저장소의 템플릿은 `deploy/systemd/` 하위에 위치합니다:
- `deploy/systemd/gon-stock03.service`: 메인 서버 감독(`Restart=on-failure`, `RestartSec=5`, `StartLimitIntervalSec=300`, `StartLimitBurst=3`, `ProtectSystem=strict`, `NoNewPrivileges=yes`, `PrivateTmp=yes`, `ReadWritePaths=` 데이터·백업·호스트 전역 계좌 Lease 디렉터리 한정)
- **단일 호스트 계좌 Lease 공유 규칙**: `systemd` 서비스(`Environment=XDG_STATE_HOME=/home/gon/.local/state`)와 동일 사용자의 일반 실행(`npm start` / CLI) 모두 동일한 호스트 전역 계좌 Lease 원장(`/home/gon/.local/state/gon-stock03/account-leases/account-leases.sqlite`)을 공유합니다. 프로젝트 로컬 하위 경로로 `STOCK_ACCOUNT_LEASE_DIR`을 분리 지정하면 중복 실행 차단 잠금이 분리되므로 반드시 동일한 호스트 전역 경로와 `ReadWritePaths`(`/home/gon/.local/state/gon-stock03`)를 유지해야 합니다.
- `deploy/systemd/gon-stock03-backup.service`: 온라인 SQLite 백업 및 복원 리허설(`oneshot`)
- `deploy/systemd/gon-stock03-backup.timer`: 평일 장외 `16:10 KST` 실행 타이머

운영 서버 등록 절차:

```bash
# 1. 프론트엔드 정적 자산 빌드 및 프로덕션 의존성 설치
cd /home/gon/llm-projects/gon-stock03
npm ci
npm run build
npm prune --omit=dev

# 2. 유닛 파일 복사 및 데몬 리로드
sudo cp deploy/systemd/gon-stock03.service /etc/systemd/system/
sudo cp deploy/systemd/gon-stock03-backup.service /etc/systemd/system/
sudo cp deploy/systemd/gon-stock03-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload

# 3. 서비스 및 평일 16:10 KST 백업 타이머 활성화
sudo systemctl enable --now gon-stock03.service
sudo systemctl enable --now gon-stock03-backup.timer

# 4. 상태 및 타이머 스케줄 확인
systemctl status gon-stock03.service
systemctl list-timers gon-stock03-backup.timer
```

---

## 4. SQLite 온라인 백업 및 복원 리허설 (`backup:sqlite` / `backup:verify`)

### 4.1 온라인 백업 (`npm run backup:sqlite`)
- Node 24 네이티브 `node:sqlite` `backup()` API와 `busy_timeout`을 사용하여 서버 무정지 상태에서 일관된 스냅샷을 추출합니다.
- **백업 대상**:
  - `workspace.sqlite`: 필수 백업 대상(미존재 시 실패 + `backup_failed` P0 알림).
  - `research.sqlite`: 파일이 존재할 때만 함께 백업하며, 아직 생성되지 않았으면 오류 없이 `skipped`로 기록합니다.
  - `account-leases.sqlite`: 호스트 프로세스 생존 점유 원장이므로 **백업 대상에서 항상 제외**됩니다.
- **원자성·보안 가드**:
  - 백업 디렉터리 `0o700`, 백업 파일 `0o600`을 강제하고 경로 체인 전체에서 심볼릭 링크(`lstat`)를 거부합니다.
  - `.tmp-...` 임시파일 백업 → `PRAGMA integrity_check` (`ok`) 검증 → 원자적 `rename` 순서로 완료하며, 실패 시 임시파일을 즉시 삭제하고 P0 알림(`backup_failed`)을 발행합니다.
  - 기본 최근 14일(`--retention-days 14`) 및 최대 14개 스냅샷(`--max-snapshots 14`) 보관 회전을 수행합니다.

수동 실행 예시:

```bash
npm run backup:sqlite -- --data-dir /home/gon/llm-projects/gon-stock03/data --backup-dir /home/gon/llm-projects/gon-stock03/backups
```

### 4.2 사본 복원 리허설 (`npm run backup:verify`)
- 백업 파일 존재만으로 백업 성공을 간주하지 않고, **별도 임시 디렉터리에 사본을 복사한 뒤 그 사본에서만** SQLite 열기 · `PRAGMA integrity_check` · 5대 핵심 테이블(`paper_orders`, `broker_executions`, `position_owners`, `foreign_orders`, `autopilot_positions`) 존재 여부를 검증하고 임시 디렉터리를 삭제합니다.
- **운영 DB 보호 가드**: 검증 대상 파일 또는 임시 디렉터리의 `realpath`가 운영 데이터 디렉터리(`/home/gon/llm-projects/gon-stock03/data`, `.local` 등) 또는 운영 DB와 같거나 내부에 있으면 즉시 에러로 중단합니다.

수동 리허설 실행:

```bash
npm run backup:verify -- --backup-dir /home/gon/llm-projects/gon-stock03/backups --live-data-dir /home/gon/llm-projects/gon-stock03/data
```

### 4.3 실제 장애 복구(Restore) 절차
1. `sudo systemctl stop gon-stock03.service`로 서버 프로세스를 먼저 완전히 정지합니다.
2. 복원할 백업 스냅샷에 대해 먼저 `npm run backup:verify -- --backup-dir <스냅샷경로>` 통과를 확인합니다.
3. 기존 손상 데이터 디렉터리를 보존 사본(`data.corrupted-<시각>`)으로 백업 이동한 뒤, 검증된 스냅샷의 `workspace.sqlite`(및 필요 시 `research.sqlite`)를 `0600` 권한으로 복사합니다(`account-leases.sqlite`는 복사하지 않음).
4. `sudo systemctl start gon-stock03.service` 기동 후 웹 UI(`/paper`, `/orders`)에서 KIS 계좌·주문 원장 대조를 먼저 수행합니다.

---

## 5. 단방향 P0 외부 웹훅 알림 (`server/notifier.ts`)

- **단방향 전용(Anti-goal 준수)**: 외부에서 명령을 수신하거나 자동매매를 원격 제어하는 기능은 일절 제공하지 않습니다.
- **보안 정책**:
  - `GON_STOCK_ALERT_WEBHOOK_URL`은 **`https:` 스킴만 허용**합니다(`http:`, `file:`, 자격증명·제어문자 포함 URL은 시작 경고 후 자동 비활성화, 전송 0건).
  - `redirect: 'error'` 및 `AbortSignal.timeout(3000)`(3초 타임아웃), 최대 64건 비동기 큐, 모든 예외 내부 격리로 매매·손절 루프를 절대 블로킹하지 않습니다.
  - 모든 본문과 `/api/state` 관측 요약(`alerting`)은 공용 `redactSensitive`를 통과해 웹훅 URL 원문·토큰·KIS 키·계좌번호가 절대 노출되지 않습니다.
- **쿨다운 및 6대 P0 이벤트**:
  - 쿨다운은 `(eventType, entityKey)` 단위로 동작하며, **`halted`, `reconcile_contradiction`, `foreign_order` 최초 발생은 쿨다운 억제에서 제외**되어 즉시 전송됩니다.
  - 연결 이벤트: `halted`, `reconcile_contradiction`, `foreign_order`, `circuit_breaker` / `feed_degraded`, `protective_resume_status`, `backup_failed`.

---

## 6. 조건부 `protective_only` 재개 운영 절차

기본 정책값은 **`protectiveResumeOnRestart: false` (OPT-IN)** 이며, 비활성 상태에서는 서버 재시작 시 항상 `disarmed` 상태를 유지합니다.

### 6.1 활성화 방법
1. `/paper` 자율 모의매매 통합 관제판의 **운용 정책 설정**에서 `재시작 시 조건부 보호 전용(손절 감시만) 자동 재개 허용`(`protectiveResumeOnRestart`)을 체크하고 저장(또는 `POST /api/autopilot/policy` CAS 업데이트)합니다.
2. 이 설정이 `true`여도 `Store` 생성자는 재개 판단을 수행하지 않으며, 오직 `server/index.ts` 서버 기동 직후 단일 평가기(`evaluateStartupProtectiveResume`)에서 아래 **8대 필수 진입 게이트**를 모두 통과할 때만 `protective_only`로 진입합니다:
   1. `protectiveResumeOnRestart === true`
   2. 직전 무장 세션과 동일한 KRX 거래일
   3. 직전 세션 `armed === true` 영속 및 `position_owners[autopilot].qty > 0` 관리 포지션 1종목 이상 존재
   4. 로컬 `unknown`/`sending` 주문 0건 및 잔존 미체결 매수(`open buy`) 0건
   5. `halted` · `reconcile_contradiction`/`executionBuyHalt` · 일일 손실 래치 · KIS 서킷브레이커 모두 비활성
   6. 계좌 배타 Lease 획득 + 초기 계좌/포지션/미결 대조 통과 + 미확인 `foreign_orders` 0건 + `probation` 0건 + 모든 관리 종목에서 `브로커 실보유 >= position_owners[autopilot].qty`
   7. KRX 달력 신선 + 정규장 시간 내 + 모든 관리 보유 종목별 개별 신선 시세 확보
   8. 최근 10분 내 프로세스 재시작 횟수 3회 이하(4회째부터 크래시 루프 보호 차단)
3. 8대 게이트 중 단 하나라도 미충족이면 `disarmed` 상태를 유지하고 `lastProtectiveResumeEvaluation.blockReasons` 기록 및 `protective_resume_status` P0 알림을 발행합니다.

### 6.2 `protective_only` 진입 후 정상 운용 복귀 또는 해제
- `protective_only` 진입 시 세션 상위 캡(`protectiveOnlyLatch = true`)이 고정되어, 장중 시간대 전환이나 실시간 WebSocket 재연결 복구가 일어나도 **신규 매수는 모든 자동 경로에서 전면 차단**되며 오직 기존 `autopilot` 관리 수량의 손절·보호매도만 감시·실행합니다.
- **일반 자율 매매(매수 포함)로 복귀하려면**: 운영자가 계좌 상태를 확인한 뒤 관제판의 **정식 자율 운용 재가동** 버튼(`POST /api/autopilot/arm`)을 명시적으로 실행합니다.
- **완전 비가동 상태로 내리려면**: 관제판의 **즉시 해제** 버튼(`POST /api/autopilot/disarm`)을 실행합니다.
