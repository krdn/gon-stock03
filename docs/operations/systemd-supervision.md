# 1단계 로컬 상시 운영 분리 (`systemd --user`) · 장후 1명령 배포/롤백 · SQLite 온라인 백업 · `protective_only` 운영 가이드

본 문서는 `gon-stock03` 모의매매 워크벤치를 개발 작업 폴더(`/home/gon/llm-projects/gon-stock03`)와 완전히 분리된 **전용 로컬 운영 디렉터리(`~/srv/gon-stock03/active`) + 비루트 `systemd --user` 상시 감독 서비스**로 운영하는 표준 절차(Item `#460`, Refs `#347` · `#344`)를 안내합니다.

---

## 1. 운영·개발 분리 아키텍처 핵심 요약

### 1.1 표준 디렉터리 및 포트 레이아웃

| 구분 | 경로 / 포트 | 권한 | 설명 |
| --- | --- | --- | --- |
| 운영 루트 | `/home/gon/srv/gon-stock03` | `0700` | 코드 릴리스 및 배포 메타데이터 상위 루트 |
| 활성 릴리스 | `/home/gon/srv/gon-stock03/active` | `0700` | **실제 디렉터리**(심볼릭 링크 아님) · `systemd --user` `WorkingDirectory` |
| 직전 릴리스 | `/home/gon/srv/gon-stock03/previous` | `0700` | `dist/` + `node_modules/` 포함 오프라인 2초 즉시 코드 롤백 보존본 |
| 배포 메타 | `/home/gon/srv/gon-stock03/last-deploy.json` | `0600` | 활성/직전 SHA, 배포 전 백업 스냅샷명, 스키마 버전 기록(비밀값 0건) |
| 영속 SQLite 원장 | `/home/gon/.local/share/gon-stock03/data` | `0700` | 코드 폴더 외부 영속 DB (`workspace.sqlite` `0600`, `research.sqlite` `0600`) |
| 백업 스냅샷 | `/home/gon/.local/state/gon-stock03/backups` | `0700` | 평일 `16:10 KST` 및 장후 배포 직전 온라인 백업 보관소 |
| 복원 리허설 임시 | `/home/gon/.local/state/gon-stock03/rehearsal` | `0700` | 사본 무결성(`PRAGMA integrity_check`) · 행 수 검증 후 `finally` 즉시 삭제 |
| 배타 잠금 | `/home/gon/.local/state/gon-stock03/prod-ops.lock` · `/tmp/gon-stock03-kis.lock` | `0600` | `prod-ops.lock`(정기 백업↔`prod:ctl` 원장·릴리스 교체 직렬화) 및 `kis.lock`(`prod:ctl`↔KIS 배치 CLI 직렬화, 세부 경계는 4.2절 참조) |
| 호스트 공유 상태 | `/home/gon/.local/state/gon-stock03/{account-leases,kis-ipc}` | `0700` | 단일 호스트 KIS 계좌 배타 Lease 및 토큰/호출 간격 IPC 공유 원장 |
| 운영 설정/인증 | `/home/gon/.config/gon-stock03/` | `0700` | `infisical-auth.json`(`0600`), 선택 `alert-webhook.env`(`0600`) |
| 상시 운영 포트 | `127.0.0.1:4303` (호환 UI+API) · `127.0.0.1:4304` (주 API+UI) | 루프백 전용 | 기존 북마크(`http://127.0.0.1:4303/dashboard`, `/paper`) 100% 그대로 유지 |
| 격리 개발 포트 | `127.0.0.1:4323` (Vite 웹) · `127.0.0.1:4324` (DEMO API) | 루프백 전용 | `npm run dev:isolated` — KIS 키 완전 제거 · 순수 로컬 DEMO 격리 실행 |

### 1.2 심볼릭 링크 0건 (`active` / `previous` 실제 디렉터리 원자적 교체) 채택 사유
- 저장소 보안 불변식인 `server/backup.ts`(`assertNoSymlinkInChain`) 및 `scripts/research-export.ts`는 루트(`/`)부터 대상 파일까지의 **전체 경로 체인에서 `lstatSync`로 심볼릭 링크를 감지하면 즉시 실패(Fail-Closed)**하도록 설계되어 있습니다.
- 따라서 `current -> releases/<sha>` 심볼릭 링크 방식을 쓰지 않고, 스테이징 폴더(`.staging-<sha>`, `0700`)에서 서비스 정지 전에 `npm ci` + `npm run build`를 모두 완료한 뒤 단시간 정지 구간에 **`active` → `previous`, `.staging` → `active` 실제 디렉터리 `rename` 교체**를 수행합니다.
- SQLite 원장은 코드 폴더 밖(`~/.local/share/gon-stock03/data`)에 완전히 분리되어 있으므로 코드 배포나 코드 롤백(`rollback`)을 실행해도 라이브 거래·연구 원장은 단 1바이트도 덮어쓰이지 않습니다.

### 1.3 비루트 `systemd --user` 하드닝 실측 기준
- 호스트 Ubuntu `systemd 259`(`loginctl show-user gon -p Linger` → `Linger=yes`) 환경에서 비루트 사용자 서비스(`~/.config/systemd/user/`)로 실행합니다.
- `User=` / `Group=` 지시자는 시스템 유닛(`/etc/systemd/system`) 전용이므로 `systemd-analyze --user verify` 경고 0건을 위해 사용자 유닛에서는 생략합니다.
- 실측 확인된 `UMask=0077`, `NoNewPrivileges=yes`, `PrivateTmp=yes`를 적용합니다. 비특권 `systemd --user`에서는 커널 마운트 네임스페이스 제약으로 호스트 `/tmp`가 공유 가시 상태(`HOST_TMP_VISIBLE`)로 동작할 수 있으므로, 복원 리허설 사본은 공용 `/tmp` 대신 반드시 `0700` 전용 디렉터리(`%h/.local/state/gon-stock03/rehearsal`) 하위에서만 생성·검증 후 즉시 삭제합니다.

---

## 2. 최초 1회 상시 운영 전환 체크리스트 (비전문가용 단계별 안내)

> **주의**: 반드시 장마감 이후(`16:46 KST` 이후) 자율 모의매매가 `해제(disarmed)`되고 미체결 주문이 `0건`인 상태에서 진행합니다.

### 1단계: 기존 개발 폴더 서버 정지 및 운영 원장 안전 이관 (`init`)
1. 기존에 터미널에서 띄워 둔 `npm run dev` 서버가 있다면 `Ctrl+C`로 정상 종료하고 포트가 비었는지 확인합니다.
   ```bash
   ss -H -ltn '( sport = :4303 or sport = :4304 )'
   ```
2. 개발 폴더(`/home/gon/llm-projects/gon-stock03`)에서 아래 1줄 명령으로 운영 폴더 트리(`0700`)를 생성하고 기존 원장(`.local/workspace.sqlite`, `research.sqlite`)을 무결성·행 수 검증 및 초기 백업 리허설과 함께 안전 이관합니다(`account-leases.sqlite` 및 잔존 `-wal`/`-shm`은 자동 제외됩니다).
   ```bash
   cd /home/gon/llm-projects/gon-stock03
   npm run prod:ctl -- init --import-from /home/gon/llm-projects/gon-stock03/.local
   ```

### 2단계: `0600` Infisical 머신 인증 파일 및 선택 알림 웹훅 설정
KIS 모의투자 앱키·시크릿·계좌번호는 유닛 파일이나 디스크 `.env`에 평문으로 저장하지 않습니다. 프로덕션 런처(`scripts/start-prod.ts`)가 기동 시 `0600` 권한의 `infisical-auth.json`을 `O_NOFOLLOW`로 읽어 단일 PID 메모리에만 주입한 뒤 `INFISICAL_*` 환경변수를 즉시 소거합니다.

```bash
# 1) 기존 개발용 Machine Identity 파일이 있다면 운영 설정 경로(0700 디렉터리 / 0600 파일)로 복사
install -d -m 0700 ~/.config/gon-stock03
install -m 0600 /home/gon/llm-projects/gon-stock03/.secrets/infisical-dev.json ~/.config/gon-stock03/infisical-auth.json

# 2) (선택) 단방향 P0 외부 웹훅 알림(GON_STOCK_ALERT_WEBHOOK_URL, https: 전용)만 별도 0600 파일에 작성
install -m 0600 /dev/null ~/.config/gon-stock03/alert-webhook.env
# 필요한 경우에만 편집기로 GON_STOCK_ALERT_WEBHOOK_URL=https://hooks.slack.com/services/... 추가 (KIS 키 기재 금지!)

# 권한 확인 (700 및 600 확인)
stat -c '%a %U:%G %n' ~/.config/gon-stock03 ~/.config/gon-stock03/infisical-auth.json
```

### 3단계: `systemd --user` 유닛 설치 및 첫 릴리스 배포·기동
```bash
# 1) 사용자 systemd 유닛 디렉터리 생성 및 템플릿 3종 복사
install -d -m 0700 ~/.config/systemd/user
cp /home/gon/llm-projects/gon-stock03/deploy/systemd/gon-stock03.service ~/.config/systemd/user/
cp /home/gon/llm-projects/gon-stock03/deploy/systemd/gon-stock03-backup.service ~/.config/systemd/user/
cp /home/gon/llm-projects/gon-stock03/deploy/systemd/gon-stock03-backup.timer ~/.config/systemd/user/
systemctl --user daemon-reload

# 2) 첫 운영 릴리스 빌드·배치 및 서비스 기동 (서비스가 아직 꺼져 있으므로 최초 1회만 --offline-service 사용)
cd /home/gon/llm-projects/gon-stock03
npm run prod:ctl -- deploy --offline-service

# 3) 부팅/로그인 무관 상시 자동 기동 및 평일 16:10 KST 백업 타이머 활성화
loginctl enable-linger "$USER"
systemctl --user enable --now gon-stock03.service
systemctl --user enable --now gon-stock03-backup.timer

# 4) 운영 상태 한눈에 확인
npm run prod:ctl -- status
```

---

## 3. 전환 후 일상 사용법 (접속 · 업데이트 · 롤백 · 복원 · 평일 개발)

### 3.1 일상 화면 접속 (기존 주소 그대로!)
- 대시보드: **`http://127.0.0.1:4303/dashboard`**
- 모의 매매·자율 운용 관제판: **`http://127.0.0.1:4303/paper`**
- 전략·연구 스튜디오: **`http://127.0.0.1:4303/research`** (API 직접 포트 `http://127.0.0.1:4304`도 동일하게 `127.0.0.1` 루프백에서 응답하며, 외부 `0.0.0.0`에는 절대 노출되지 않습니다.)

### 3.2 평일 장중 코드 수정·기능 개발 (`npm run dev:isolated`)
상시 운영 서버(`4303`/`4304`)가 돌아가는 중에는 개발 폴더(`/home/gon/llm-projects/gon-stock03`)에서 브랜치를 바꾸거나 빌드·테스트를 해도 운영 서버에 아무 영향이 없습니다.
- 실수로 개발 폴더에서 `npm run dev`를 실행하면 `4303`/`4304` 포트 점유를 먼저 감지하여 KIS 키 조회 없이 즉시 차단하고 아래 격리 명령을 안내합니다.
- 개발 중인 화면을 브라우저로 띄워 확인하려면:
  ```bash
  cd /home/gon/llm-projects/gon-stock03
  npm run dev:isolated
  ```
  - **접속 주소**: **`http://127.0.0.1:4323/dashboard`** (전용 로컬 API `http://127.0.0.1:4324`)
  - **완전 격리 보장**: `STOCK_DEV_DEMO_ONLY=1`이 강제되어 Infisical 조회를 건너뛰고 모든 `KIS_*`·`INFISICAL_*`·`OPENDART_*`·`GON_STOCK_ALERT_WEBHOOK_*` 변수가 제거된 **순수 DEMO 모드**로만 열립니다. 또한 계좌 Lease와 KIS IPC도 `.local/isolated-runtime/{account-leases,kis-ipc}`로 분리되고 운영 `4304` 서버는 `4323` Origin 요청을 `403`으로 차단하므로 개발 화면에서 운영 KIS 계좌나 운영 DB를 건드리는 것이 원천 불가능합니다.

### 3.3 장후 운영 서버 새 버전 업데이트 (`deploy`)
개발 PR이 `main`에 병합된 뒤 **평일 `16:46 KST` 이후(또는 주말)**에 딱 1줄만 실행합니다:

```bash
cd /home/gon/llm-projects/gon-stock03
git pull --ff-only origin main
npm run prod:ctl -- deploy
```
- **자동 수행되는 7중 안전 절차**:
  1. `prod-ops.lock` 및 `/tmp/gon-stock03-kis.lock` 커널 `flock` 획득(정기 백업과 동시 실행 원천 차단)
  2. KRX 달력 신선도(Fail-Closed) 및 평일 `08:00 ~ 16:45 KST` 장중·장후 수집/백업 시간대 자동 차단
  3. 운영 서버 `/api/state` · `/api/kis/ledger` · 원장 3중 점검 (`autopilot.armed === false` 및 미체결/전송중/불명 주문 `0건` 아니면 즉시 거부)
  4. 서비스 정지 **전** 온라인 SQLite 백업 생성 + `0700` 격리 사본 복원 리허설(`PRAGMA integrity_check` + 핵심 테이블 행 수 일치 확인 후 임시 사본 즉시 삭제)
  5. 서비스 정지 **전** `.staging-<sha>`에서 `npm ci` + `npm run build` 완료(다운타임 수 초 이내 최소화)
  6. 정지 직전 TOCTOU 재검증 → 단시간 정지 → `active`/`previous` 원자적 교체 → 재기동 → `4304`·`4303` `/api/state`, `/api/research/overview`, `ss` `127.0.0.1` 루프백 단독 바인딩 4중 헬스체크
  7. 헬스체크 실패 시 WAL·기동 중 스키마 변경 경합을 막기 위해 먼저 `systemctl --user stop gon-stock03.service`로 서비스를 정지한 뒤, 정지 상태와 `4303`/`4304` 루프백 리스너 종료를 검증합니다.
     - **정지 미확인 Fail-Closed 3개 분기(`HEALTHCHECK_FAILED`)**: ① `systemctl --user is-active` 정지 상태 조회 실패, ② `4303`/`4304` 루프백 리스너 조회 실패, ③ 정지 미확인(서비스가 `inactive`/`failed`가 아니거나 리스너가 1개 이상 잔존) 중 하나라도 발생하면 DB 스키마 판독 및 자동 롤백을 즉시 중단(Fail-Closed)합니다. 이때 `active`에는 실패한 신규 릴리스가, `previous`에는 직전 릴리스가 그대로 남아 있으므로 아래 수동 점검·복구 절차를 따릅니다.
     - **정지 확인 후 스키마 호환성 판정**: `workspace.sqlite`·`research.sqlite` 스키마가 직전 배포 전 기준과 호환되면 라이브 SQLite를 건드리지 않고 직전 `previous` 릴리스로 즉시 자동 롤백·재기동(`HEALTHCHECK_FAILED_AUTO_ROLLED_BACK`; 롤백 기동마저 실패하면 서비스를 안전 정지하고 `AUTO_ROLLBACK_HEALTHCHECK_FAILED` 보고)합니다. 스키마가 변경되었거나 호환성을 검증할 수 없으면 자동 롤백을 중단(`HEALTHCHECK_FAILED_SCHEMA_CHANGED_MANUAL_RESTORE_REQUIRED`)하고 사전 백업 스냅샷 기반 수동 `restore` 명령을 안내합니다.
       - **주의 (`AUTO_ROLLBACK_HEALTHCHECK_FAILED`)**: 이 오류 시점에는 자동 롤백으로 이미 `active`(직전 릴리스)와 `previous`(실패한 신규 릴리스)가 교체된 상태입니다. 직후 수동 `rollback [--offline-service]`를 재실행하면 실패했던 신규 릴리스로 다시 되돌아갈 수 있으므로, 반드시 `npm run prod:ctl -- status`로 `activeReleaseSha`를 먼저 확인하세요.
- **수동 점검·복구 명령 (Fail-Closed 정지 미확인 또는 자동 롤백 중단 시)**:
  ```bash
  # 1) 서비스 상태 · 최근 로그 · 4303/4304 리스너 · 배포 메타(activeReleaseSha / preDeployBackupSnapshot) 확인
  systemctl --user status gon-stock03.service
  journalctl --user -u gon-stock03.service -n 100 --no-pager
  ss -ltnp | grep -E '4303|4304'
  npm run prod:ctl -- status

  # 2) DB 스키마 변경이 없고 active에 실패한 신규 릴리스가 아직 남아 있는 경우(HEALTHCHECK_FAILED 정지 미확인 등)에만 코드 롤백
  #    ※ 주의: AUTO_ROLLBACK_HEALTHCHECK_FAILED 시점에는 이미 active/previous가 자동 교체된 상태이므로
  #       수동 rollback [--offline-service]를 재실행하면 실패했던 신규 릴리스로 다시 되돌아갑니다!
  #    - 서비스가 active로 정상 응답 중이면:
  npm run prod:ctl -- rollback
  #    - 서비스가 정지(inactive/failed)되고 4303/4304 리스너가 0건이면(필요 시 먼저 systemctl --user stop gon-stock03.service):
  npm run prod:ctl -- rollback --offline-service

  # 3) 스키마 변경 등으로 코드 단독 롤백이 차단된 경우(사전 백업 스냅샷 복원 후 오프라인 코드 롤백)
  systemctl --user stop gon-stock03.service
  ss -ltnp | grep -E '4303|4304'
  npm run prod:ctl -- restore --snapshot <사전백업스냅샷> --confirm-restore
  npm run prod:ctl -- rollback --offline-service
  ```
- **병합 후 첫 배포 시 레거시 `previous` 릴리스(`initialResearchSchema` 부재) 주의사항**:
  - 이 변경 이전 버전으로 배포된 기존 운영 `active` 릴리스(`.release-meta.json`)에는 `initialResearchSchema` 메타데이터가 없습니다. 따라서 병합 후 첫 배포에서 기존 원장에 없던 `research.sqlite`가 실패한 신규 릴리스 기동 중 최초 생성(`absent → created`)되고 헬스체크 실패·자동 롤백 판정에 진입하는 경우에만, `previous` 릴리스의 `server/research/research-store.ts`를 격리 실행하는 레거시 런타임 프로브(10초 타임아웃)에 의존합니다.
  - 레거시 프로브가 실패(10초 타임아웃 초과, 구 `ResearchStore` 생성자 불일치 등)하면 의도된 Fail-Closed 정지(`HEALTHCHECK_FAILED_SCHEMA_CHANGED_MANUAL_RESTORE_REQUIRED`)가 발생하며 자동 롤백이 중단됩니다. 이 경우 `deploy`가 서비스 정지 전에 자동 생성한 사전 백업 스냅샷(`~/srv/gon-stock03/last-deploy.json`의 `preDeployBackupSnapshot`)을 확인해 위 3번 절차대로 수동 `restore --snapshot <사전백업스냅샷> --confirm-restore` 후 `npm run prod:ctl -- rollback --offline-service`로 복구합니다. (장기 운영 원장에 `research.sqlite`가 이미 존재하는 경우에는 이 경로가 발동하지 않으며, 첫 배포 이후 릴리스부터는 `.release-meta.json`에 `initialResearchSchema`가 기록됩니다.)
- 변경 없이 사전 가드와 실행 계획만 점검하려면 `--dry-run`을 붙입니다(파일·DB·서비스 변이 0바이트 보장):
  ```bash
  npm run prod:ctl -- deploy --dry-run
  ```

### 3.4 상태 점검 (`status`) 및 2초 코드 되돌리기 (`rollback`)
```bash
# 운영 서비스 상태 · 현재/직전 배포 커밋 · 루프백 리스너 · 최근 백업 확인 (비밀값·잔고 미출력)
npm run prod:ctl -- status

# 새 코드에 문제가 있을 때 라이브 거래 DB는 그대로 유지한 채 직전 버전(previous)으로 즉시 복귀
npm run prod:ctl -- rollback
```

### 3.5 비상 SQLite 원장 복원 (`restore`)
디스크 손상이나 비호환 스키마 장애로 백업 스냅샷 시점의 DB를 되돌려야 할 때만 사용합니다.
```bash
# 1) 먼저 운영 서비스를 완전히 정지합니다 (정지되지 않으면 restore가 거부합니다)
systemctl --user stop gon-stock03.service

# 2) 복원할 스냅샷 이름과 --confirm-restore 확인 플래그를 함께 지정해 복원합니다
npm run prod:ctl -- restore --snapshot <스냅샷이름> --confirm-restore

# 3) 서비스 재기동 후 /paper 화면에서 KIS 계좌·주문 원장 대조를 먼저 수행합니다
systemctl --user start gon-stock03.service
npm run prod:ctl -- status
```
- `restore`는 현재 라이브 DB(`-wal`/`-shm` 포함)를 먼저 `~/.local/state/gon-stock03/pre-restore-<시각>`(`0700`/`0600`)에 대피 보존하고, 스냅샷을 `0700` 리허설 폴더에서 `backup:verify`(`verifySqliteBackup`)로 선검증한 뒤, 구 WAL 재생 손상을 막기 위해 라이브 폴더의 잔존 `-wal`/`-shm`/`-journal`을 완전 삭제하고 검증된 `.sqlite`(`0600`)만 원자적으로 복원합니다(`account-leases.sqlite` 제외).

---

## 4. 단일 호스트 계좌 Lease 공유 · 백업 · P0 알림 · `protective_only` 정책

### 4.1 호스트 전역 단일 계좌 Lease 공유 규칙
- 상시 운영 서비스(`Environment=XDG_STATE_HOME=%h/.local/state`)와 동일 사용자의 일반 CLI 실행 모두 동일한 호스트 전역 계좌 Lease 원장(`/home/gon/.local/state/gon-stock03/account-leases/account-leases.sqlite`) 및 KIS IPC 디렉터리(`/home/gon/.local/state/gon-stock03/kis-ipc`)를 공유하여 동일 모의계좌 중복 점유를 커널/SQLite 수준에서 차단합니다.
- 반면 `npm run dev:isolated`는 KIS 자격증명을 모두 제거한 DEMO 전용 모드이며 `.local/isolated-runtime/{account-leases,kis-ipc}`를 사용하여 운영 상태 디렉터리와 물리적으로도 접촉하지 않습니다.

### 4.2 일일 정기 온라인 백업 및 복원 리허설 (`backup:sqlite` / `backup:verify`) 및 배타 잠금 경계
- `gon-stock03-backup.timer`가 평일 `16:10:00 Asia/Seoul`마다 `gon-stock03-backup.service`를 트리거하며, 단일 끊김 없는 `prod-ops.lock` 커널 `flock` 보호 하에 온라인 백업과 `0700` 사본 복원 리허설(`scripts/backup-sqlite.ts --and-verify`, `npm run backup:verify`와 동일 검증 코어)을 한 프로세스 안에서 원자적으로 수행합니다.
- **잠금 파일 2종의 역할·보장 경계**:
  | 잠금 파일 | 참여 주체 | 보장 경계 |
  | --- | --- | --- |
  | `~/.local/state/gon-stock03/prod-ops.lock` (`0600`) | `gon-stock03-backup.service` ↔ `prod-ctl.ts` (`init`/`deploy`/`rollback`/`restore`) | SQLite 온라인 백업·복원 리허설과 운영 원장 교체·`active`/`previous` 디렉터리 원자적 교체 간 동시 실행 충돌을 직렬화합니다. 사용자 상태 디렉터리(`%h/.local/state`)에 위치하므로 `PrivateTmp=yes` 환경에서도 호스트와 동일 inode를 공유합니다. |
  | `/tmp/gon-stock03-kis.lock` (`0600`) | `prod-ctl.ts` (`init`/`deploy`/`rollback`/`restore`) ↔ `gon-stock03-auto-arm.service`(`08:40`, `PrivateTmp=no`) ↔ `#423`(`08:30` 장전 관찰 생성) ↔ OS `flock -n /tmp/gon-stock03-kis.lock ...`로 래핑 실행하는 KIS 배치·동기화·모의전략 CLI | **외부 운영 스크립트 간 직렬화 전용 잠금**입니다. 상시 서버 `gon-stock03.service`는 `PrivateTmp=yes`로 실행되므로 호스트 `/tmp/gon-stock03-kis.lock`과 파일시스템 네임스페이스를 공유하지 않으며, 본 잠금은 외부 운영 스크립트(`#423`·`08:40` 자동 무장·`prod:ctl`·장후 일봉 동기화 `flock -n /tmp/gon-stock03-kis.lock npx tsx scripts/sync-adjusted-daily.ts` 등 수동 운영 CLI) 간 동시 실행을 직렬화합니다(`scripts/sync-adjusted-daily.ts`의 스크립트 내부 자체 잠금 기본값은 `/tmp/gon-stock03-kis-sync.lock`으로 별도이며, `prod:ctl`과의 상호 배제는 위 외부 `flock -n /tmp/gon-stock03-kis.lock` 래핑 실행을 전제로 합니다). 향후 공용 `/tmp` 대신 `0700` 소유자 전용 런타임/상태 디렉터리(예: `%h/.local/state/gon-stock03/kis.lock`)로 이전할 때는 반드시 **`#423`·`08:40` 자동 무장 유닛·`prod:ctl`을 동시에 단일 경로로 통일**해야 합니다. `gon-stock03-backup.service`는 KIS API를 호출하지 않는 읽기 전용 SQLite 온라인 백업이므로 `/tmp/gon-stock03-kis.lock`을 획득하지 않습니다(`prod-ctl.ts`는 항상 `kis.lock` → `prod-ops.lock` 고정 순서로 양쪽 잠금을 모두 획득해 교착을 방지합니다). |
- **`active` 디렉터리 교체 경합 방어 (`WorkingDirectory` vs `flock` 후 `--chdir`) 및 잠금 대기 여유(`-w 240`)**:
  - `gon-stock03-backup.service`는 `WorkingDirectory=%h/srv/gon-stock03`(교체되지 않는 상위 루트)에서 시작하고, `/usr/bin/flock -F -w 240 %h/.local/state/gon-stock03/prod-ops.lock`으로 배타 잠금을 획득한 **직후** `/usr/bin/env --chdir=%h/srv/gon-stock03/active`로 작업 디렉터리를 재해석한 뒤 `/usr/bin/node --import tsx %h/srv/gon-stock03/active/scripts/backup-sqlite.ts --and-verify ...`를 실행합니다.
  - 이를 통해 `flock` 대기 도중 `prod:ctl deploy`/`rollback`이 `active`를 교체(`rename`)하고 구 `.trash-prev-*`를 삭제하더라도, 백업 프로세스가 구 inode에서 `tsx` 로더를 로드하거나 `ENOENT`로 실패하는 경합을 원천 차단합니다.
  - 대기 한도 `-w 240`(4분)은 짧은 잠금 경합을 넘기기 위한 상한입니다. 실제 `scripts/prod-ctl.ts`의 기동 헬스체크는 `attempt <= 30`(31회 시도) × (최대 3초 `fetch` + 1초 대기)로 **헬스체크 1회 최악 약 124초**, 자동 롤백 포함 **최악 약 248초**가 걸리며, 여기에 `prod-ops.lock`을 연속 보유한 채 수행하는 사전 온라인 백업·복원 리허설·스테이징 빌드(`npm ci`·`npm run build`) 시간까지 더해집니다. 따라서 평일 정규 `16:10 KST` 백업은 KRX 시간 가드(`08:00~16:45 KST`)로 배포와 분리되지만, 호스트 재부팅 후 `Persistent=true` 지연 백업이나 수동 백업이 장후 배포와 겹치면 `-w 240`이 이를 흡수하지 못하고 `flock` 타임아웃(비0 종료)이 발생하는 것이 정상 기대 동작입니다. 이 경우에도 데이터·SQLite 원장 오염 없이 Fail-Closed로 안전하게 종료되며(배포 직전 온라인 백업은 `deploy`가 별도로 생성), 장후 배포 창에서는 `gon-stock03-backup.timer`/수동 백업 비실행 여부를 먼저 확인(`systemctl --user is-active gon-stock03-backup.service`)하고 타임아웃으로 종료된 백업은 배포 완료 후 `systemctl --user start gon-stock03-backup.service`로 재실행합니다.
- 수동 점검이 필요할 때:
  ```bash
  npm run backup:verify -- --backup-dir ~/.local/state/gon-stock03/backups --live-data-dir ~/.local/share/gon-stock03/data --temp-dir ~/.local/state/gon-stock03/rehearsal
  ```

### 4.3 단방향 P0 외부 웹훅 알림 (`server/notifier.ts`)
- `~/.config/gon-stock03/alert-webhook.env`(`0600`)에 설정하는 `GON_STOCK_ALERT_WEBHOOK_URL`은 **`https:` 스킴 단방향 발신 전용**입니다(원격 명령 수신 없음).
- 모든 알림 본문과 `/api/state` 관측 요약은 `redactSensitive`를 통과하며, `halted`, `reconcile_contradiction`, `foreign_order` 최초 발생은 쿨다운 없이 즉시 전송됩니다.

### 4.4 조건부 `protective_only` 재개 운영 정책 (`protectiveResumeOnRestart`)
- 기본값은 `protectiveResumeOnRestart: false`(OPT-IN)이며, 비활성 시 재기동 후 항상 안전하게 `disarmed` 상태를 유지합니다.
- `/paper` 관제판에서 `protectiveResumeOnRestart`를 활성화한 경우에도 기동 직후 `evaluateStartupProtectiveResume`의 **8대 필수 진입 게이트**(동일 KRX 거래일, 관리 보유 포지션 존재, 미결/불명 주문 0건, 위험 래치 비활성, 계좌 Lease 및 브로커 실보유 대조 통과, 정규장 신선 시세 확보, 10분 내 재시작 3회 이하)를 전수 통과할 때만 신규 매수가 차단된 보호매도 전용(`protective_only`)으로 진입합니다.

### 4.5 평일 `08:40 KST` KIS 모의 전용 결정론적 자동 무장 (`gon-stock03-auto-arm.timer` · `TIER_2` Opt-In)
- **설계 목적 및 2중 Fail-Closed 잠금**:
  - `deploy/systemd/gon-stock03-auto-arm.timer`(`OnCalendar=Mon..Fri *-*-* 08:40:00 Asia/Seoul`, `Persistent=false`, `AccuracySec=5s`)가 `deploy/systemd/gon-stock03-auto-arm.service`를 트리거해 `scripts/pre-open-auto-arm.ts`를 실행합니다.
  - `Persistent=false`로 고정되어 호스트 지연 부팅 시 `09:00 KST` 정규장 개장 이후 추격 무장이 절대 발생하지 않으며, 스크립트(`08:35:00~08:55:00 KST` 미만)와 서버 `PaperAutopilot.arm()` 최상단 2차 가드(`requirePaperAccount: true`, `expectedExecutionMode: 'live_paper'`, `requirePreOpenWindow: true`)가 기무장 `200 OK` 멱등 분기보다 먼저 모의 계좌·실행 모드·장전 시각 창을 이중 검증합니다.
  - 스크립트는 `node:sqlite`·`server/store` 등 DB 모듈을 일절 로드하지 않는 순수 `127.0.0.1:4304` 루프백 HTTP 클라이언트로 동작(`SIGBUS` 원천 차단)하며, `POST /api/autopilot/arm` `200 OK` 직후에도 `GET /api/state`를 재조회해 정식 매수 가능 상태(`ARMED_READY`, `exit 0`)와 당일 매수 차단 상태(`ARMED_DEGRADED`, `exit 1`: `ledgerBuyAllowed=false` · `baselineUnverified` · `protectiveOnlyLatch`)를 명확히 분리해 `journalctl --user`에 비민감 JSON(계좌번호·잔고·시크릿·토큰 원문 0건)으로 기록합니다.
- **유닛 타임아웃 예산(`TimeoutStartSec=240`) 및 `ARM_OUTCOME_UNKNOWN` 운영자 대응 절차**:
  - `gon-stock03-auto-arm.service`는 `Type=oneshot`과 **`TimeoutStartSec=240`**(4분)을 명시합니다. 이는 외부 잠금 대기(`/usr/bin/flock -F -w 60`) 최대 60초 + 사전 `GET /api/state`(5초) + `POST /api/kis/check`(20초) + 재확인 `GET /api/state`(5초) + `POST /api/autopilot/arm`(25초) + 사후 검증 `GET /api/state`(5초) 합산 최악 약 120초에 충분한 여유를 두어, systemd 강제 `SIGTERM`으로 인해 사후 상태 대조 JSON 로그가 유실되는 것을 방지합니다.
  - `POST /api/autopilot/arm` 호출 중 클라이언트 타임아웃·중단(`TimeoutError`/`AbortError`)이 발생하면 스크립트는 **무장 요청을 절대 재전송하지 않고(`armAttempts=1`)** 읽기 전용 `GET /api/state`를 1회 사후 대조한 뒤 **`status="ARM_OUTCOME_UNKNOWN"`(`exit 1`)**으로 안전 종료합니다(`reasonCode`: 서버 무장이 관측된 경우 `ARM_TIMEOUT_OBSERVED_ARMED`, 아직 `arming`/미무장인 경우 `ARM_TIMEOUT_OUTCOME_UNKNOWN`, 사후 조회마저 실패한 경우 `ARM_OUTCOME_UNKNOWN`).
  - `ARM_OUTCOME_UNKNOWN`(`gon-stock03-auto-arm.service` 실패 알림) 발생 시 운영자는 **`09:00 KST` 정규장 개장 전**에 아래 순서로 실제 무장 상태를 확인하고 조치합니다:
    ```bash
    # 1) 자동 무장 유닛의 마지막 비민감 JSON 판정 로그(reasonCode · armed · phase · degradedReasons) 확인
    journalctl --user -u gon-stock03-auto-arm.service -n 20 --no-pager

    # 2) 상시 서버 최신 상태 확인(또는 브라우저 http://127.0.0.1:4303/paper 관제판 확인)
    curl -fsS http://127.0.0.1:4304/api/autopilot | jq '{armed, phase, wsMode, ledgerBuyAllowed: .effectiveLimits.ledgerBuyAllowed, baselineUnverified, protectiveOnlyLatch}'
    ```
    - 서버에서 뒤늦게 정상 무장이 완료되어 `armed=true`, `phase="pre_open_ready"`, `ledgerBuyAllowed=true`, `baselineUnverified=false`, `protectiveOnlyLatch=false`로 확인되면 추가 재무장 없이 그대로 개장을 대기합니다.
    - 여전히 `phase="arming"`에 멈춰 있거나 `armed=false`, `baselineUnverified=true`, `ledgerBuyAllowed=false`, 혹은 미해결 주문 경고가 동반된 경우에는 `/paper` 관제판에서 즉시 수동 `해제(Disarm)`(또는 KIS 계좌·원장 대조 후 `08:55 KST` 이전 재무장)하여 불확정 상태로 정규장에 진입하지 않도록 조치합니다.
- **호스트 `/tmp/gon-stock03-kis.lock` 직렬화 경계 및 향후 `0700` 전용 경로 이전 규칙**:
  - 상시 운영 서버 `gon-stock03.service`는 `PrivateTmp=yes`인 반면, `gon-stock03-auto-arm.service`는 **`PrivateTmp=no`를 명시**하고 `/usr/bin/flock -F -w 60 /tmp/gon-stock03-kis.lock`을 사용합니다(60초 타임아웃 시 무잠금 폴백 없이 즉시 비0 종료).
  - 따라서 호스트 `/tmp/gon-stock03-kis.lock`은 상시 서버 내부와의 잠금이 아니라 **외부 운영 스크립트(`#423` 평일 `08:30` 장전 관찰 생성 · `08:40` 자동 무장 · `prod:ctl` · 수동 운영 CLI) 간 직렬화 전용**입니다. 향후 공용 `/tmp`에서 `0700` 소유자 전용 런타임 디렉터리(예: `%h/.local/state/gon-stock03/kis.lock`)로 이전할 때는 반드시 **`#423`과 `08:40` 자동 무장 유닛 및 `prod:ctl`을 동시에 통일**해야 합니다.
- **소유자 `TIER_2` Hard Gate 승인 후 수동 활성화 절차 (Opt-In)**:
  - 코드 배포(`prod:ctl deploy`)만으로는 자동 무장 타이머가 자동 활성화되지 않습니다. 반드시 선행 이슈 점검 및 **소유자 `TIER_2` Hard Gate 명시 승인 후** 운영자가 아래 명령으로 수동 설치·활성화합니다:
    ```bash
    cp /home/gon/srv/gon-stock03/active/deploy/systemd/gon-stock03-auto-arm.service ~/.config/systemd/user/
    cp /home/gon/srv/gon-stock03/active/deploy/systemd/gon-stock03-auto-arm.timer ~/.config/systemd/user/
    systemctl --user daemon-reload
    # 소유자 TIER_2 Hard Gate 승인 완료 후에만 실행 (Opt-In):
    systemctl --user enable --now gon-stock03-auto-arm.timer
    systemctl --user list-timers gon-stock03-auto-arm.timer
    ```
