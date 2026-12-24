# 홈서버(`192.168.0.5`) 2단계 `live_paper` 무손실 컷오버 런북

본 문서는 로컬 PC(`gon-stock03.service`)에서 상시 운영 중인 KIS 모의투자(`live_paper`) 워크벤치와 영속 SQLite 원장을 홈서버(`192.168.0.5`, `/data/gon-stock03`)의 Docker 컨테이너(`docker-compose.yml` + `docker-compose.live-paper.yml`)로 무손실 이관하고, 로컬 PC에서는 OpenSSH 루프백 터널(`127.0.0.1:4303`/`4304`)로 동일하게 접속하기 위한 표준 운영 절차서다.

> **승인 및 시간창 절대 규칙 (`TIER_2` Hard Gate)**
> - 본 런북의 실제 실행은 **PR 병합 완료 + 소유자 명시적 `TIER_2` 승인 후**에만 수행한다.
> - **평일 정규장 및 장후 보호 시간대(`08:00 ~ 16:45 KST`)에는 컷오버·컨테이너 교체·원장 이관을 절대 금지**한다.
> - 컷오버 권장 시간창은 **평일 정규장 마감(`15:30 KST`) 및 로컬 일일 백업(`16:10 KST`)·장후 정리 창(`16:45 KST`) 완료 이후(`17:10 KST` 이후 권장)** 또는 **KRX 휴장일(주말·공휴일)**이다.

---

## 1. 사전 아키텍처 및 보안 경계 요약

| 구분 | 로컬 PC (컷오버 후) | 홈서버 (`192.168.0.5`, `/data/gon-stock03`) |
| --- | --- | --- |
| 상시 서버 | `gon-stock03.service` **비활성(`disabled`)** | `docker compose -f docker-compose.yml -f docker-compose.live-paper.yml` (`127.0.0.1:4304`/`4303`) |
| 로컬 접속 경로 | `gon-stock03-tunnel.service` (`Conflicts=gon-stock03.service`) | 호스트 `0.0.0.0` 미노출 · `127.0.0.1` 루프백 전용 |
| 시크릿 주입 | 로컬 인증 파일 불필요(터널만 유지) | `./volumes/secrets/infisical-auth.json`(`0600`, `:ro` 마운트 → `/app/secrets/infisical-auth.json` 고정 상수 인프로세스 로드, `/proc/PID/environ` `KIS_*`/`INFISICAL_*` **0건**) |
| 송신 경계 | N/A | 브리지 `br-gonstocklp`(`enable_icc=false`) + `installLivePaperOutboundGuard` (`(스킴, 호스트, 포트)` 튜플·공인 IP·DNS 핀닝, 실전 `openapi.koreainvestment.com` 및 `:21000` 영구 차단) |
| 정기 배치 | 로컬 타이머 **전면 비활성(`disabled`)** | `16:10` `gon-stock03-backup.timer`(활성), `17:00` `gon-stock03-ai-alpha-scores.timer`(활성), `08:40` `auto-arm` / `18:15` `alpha-forward-paper`(기본 비활성 Opt-In) |

---

## 2. 장후 무손실 컷오버 3단계 절차

### 1단계: 로컬 PC 자율매매 안전 해제 · 온라인 백업 검증 · 로컬 서비스 정지

1. **자율매매 `disarmed` 및 미체결 주문 `0건` 확인**:
   ```bash
   curl -fsS -H 'Host: 127.0.0.1:4304' http://127.0.0.1:4304/api/autopilot | jq '{armed: .armed, phase: .phase}'
   curl -fsS -H 'Host: 127.0.0.1:4304' http://127.0.0.1:4304/api/kis/ledger | jq '.orders | map(select(.remaining > 0 and (.cancelled | not))) | length'
   ```
   - `armed: false`, `phase: "disarmed"`, 미체결 수 `0`임을 반드시 확인한다(`armed: true`이면 `/paper` 화면 또는 API로 즉시 `disarm` 후 진행).

2. **정지 직전 로컬 온라인 백업 + 격리 복원 리허설**:
   ```bash
   cd ~/srv/gon-stock03/active
   node --import tsx scripts/backup-sqlite.ts --and-verify \
     --data-dir ~/.local/share/gon-stock03/data \
     --backup-dir ~/.local/state/gon-stock03/backups \
     --live-data-dir ~/.local/share/gon-stock03/data \
     --temp-dir ~/.local/state/gon-stock03/rehearsal
   ```

3. **로컬 `gon-stock03` 상시 서비스 및 모든 로컬 타이머 정지·비활성화(이중 계좌 접속 원천 차단)**:
   ```bash
   systemctl --user disable --now \
     gon-stock03-auto-arm.timer \
     gon-stock03-backup.timer \
     gon-stock03-ai-alpha-scores.timer \
     gon-stock03-alpha-forward-paper.timer 2>/dev/null || true
   systemctl --user disable --now gon-stock03.service
   systemctl --user is-active gon-stock03.service || true
   ```
   - 정지 완료 후 WAL 체크포인트가 반영된 최신 백업 스냅샷(또는 정지 후 생성한 최종 온라인 백업 스냅샷) 디렉터리의 `workspace.sqlite`(및 `research.sqlite`) SHA-256 해시를 기록한다:
   ```bash
   LATEST_SNAP="$(ls -1dt ~/.local/state/gon-stock03/backups/snapshot-* | head -n 1)"
   sha256sum "$LATEST_SNAP"/workspace.sqlite "$LATEST_SNAP"/research.sqlite 2>/dev/null || sha256sum "$LATEST_SNAP"/workspace.sqlite
   ```

---

### 2단계: 홈서버(`192.168.0.5`) 시크릿·원장 배치 · 프리플라이트 · `live_paper` 컨테이너 기동

1. **홈서버 기존 1단계 `DEMO` 컨테이너 정지 및 `DEMO` 원장 아카이브 분리**:
   ```bash
   ssh gon@192.168.0.5 '
     set -euo pipefail
     cd /data/gon-stock03
     docker compose down
     if [ -f ./data/ledger/.gon-stock03-demo-ledger.json ]; then
       ARCHIVE_DIR="./volumes/backups/phase1-demo-archive-$(date +%Y%m%d-%H%M%S)"
       install -d -m 0700 "$ARCHIVE_DIR"
       mv ./data/ledger/.gon-stock03-demo-ledger.json ./data/ledger/*.sqlite* "$ARCHIVE_DIR"/ 2>/dev/null || true
     fi
   '
   ```
   - `live_paper` 런처와 프리플라이트는 `./data/ledger/.gon-stock03-demo-ledger.json` 또는 `workspace.sqlite` 내부 `_gon_demo_ledger_origin` 테이블이 하나라도 남아 있으면 `LIVE_PAPER_DEMO_LEDGER_FORBIDDEN`으로 즉시 기동을 차단한다.

2. **최신 `main` 반영 및 6대 바인드 디렉터리(`0700`, `1000:1000`) 사전 준비**:
   ```bash
   ssh gon@192.168.0.5 '
     set -euo pipefail
     cd /data/gon-stock03
     git fetch origin main && git checkout main && git pull --ff-only origin main
     node --import tsx scripts/container-preflight.ts --mode live_paper --prepare
   '
   ```

3. **단일 인증 SSOT(`./volumes/secrets/infisical-auth.json`, `0600`) 및 검증된 원장(`0600`) 전송·해시 대조**:
   ```bash
   # 로컬 PC에서 검증된 스냅샷 원장 및 Machine Identity 파일 전송 (권한 0600 유지)
   scp -p "$LATEST_SNAP"/workspace.sqlite gon@192.168.0.5:/data/gon-stock03/data/ledger/workspace.sqlite
   if [ -f "$LATEST_SNAP/research.sqlite" ]; then
     scp -p "$LATEST_SNAP"/research.sqlite gon@192.168.0.5:/data/gon-stock03/data/ledger/research.sqlite
   fi
   # AI Alpha 웨어하우스 및 최신 스코어(실존 시) 동기화
   if [ -f ~/.local/share/gon-stock03/data/alpha-warehouse.sqlite ]; then
     scp -p ~/.local/share/gon-stock03/data/alpha-warehouse.sqlite gon@192.168.0.5:/data/gon-stock03/data/warehouse/alpha-warehouse.sqlite
   fi
   scp -p ~/.config/gon-stock03/infisical-auth.json gon@192.168.0.5:/data/gon-stock03/volumes/secrets/infisical-auth.json
   if [ -f ~/.config/gon-stock03/alert-webhook.env ]; then
     scp -p ~/.config/gon-stock03/alert-webhook.env gon@192.168.0.5:/data/gon-stock03/volumes/secrets/alert-webhook.env
   fi

   ssh gon@192.168.0.5 '
     set -euo pipefail
     cd /data/gon-stock03
     chmod 0700 ./data ./data/ledger ./data/ai-alpha ./data/warehouse ./volumes ./volumes/backups ./volumes/state ./volumes/secrets
     chmod 0600 ./data/ledger/*.sqlite ./volumes/secrets/infisical-auth.json
     [ -f ./volumes/secrets/alert-webhook.env ] && chmod 0600 ./volumes/secrets/alert-webhook.env || true
     sha256sum ./data/ledger/workspace.sqlite ./data/ledger/research.sqlite 2>/dev/null || sha256sum ./data/ledger/workspace.sqlite
   '
   ```
   - 로컬 `LATEST_SNAP`의 SHA-256 해시와 홈서버 수신 파일의 SHA-256 해시가 **100% 일치**하는지 대조한다.

4. **읽기 전용 `live_paper` 프리플라이트 하드게이트 통과 및 컨테이너 빌드·기동**:
   ```bash
   ssh gon@192.168.0.5 '
     set -euo pipefail
     cd /data/gon-stock03
     node --import tsx scripts/container-preflight.ts --mode live_paper
     docker compose -f docker-compose.yml -f docker-compose.live-paper.yml config --no-interpolate >/dev/null
     docker compose -f docker-compose.yml -f docker-compose.live-paper.yml up -d --build
   '
   ```

5. **홈서버 `systemd --user` 유닛 설치 (`backup` · `ai-alpha-scores` 활성, `auto-arm` · `alpha-forward-paper` 기본 비활성 Opt-In)**:
   ```bash
   ssh gon@192.168.0.5 '
     set -euo pipefail
     loginctl enable-linger gon
     install -d -m 0700 ~/.config/systemd/user
     install -m 0600 /data/gon-stock03/deploy/systemd/homeserver/gon-stock03-*.service ~/.config/systemd/user/
     install -m 0600 /data/gon-stock03/deploy/systemd/homeserver/gon-stock03-*.timer ~/.config/systemd/user/
     systemctl --user daemon-reload
     systemctl --user enable --now gon-stock03-backup.timer gon-stock03-ai-alpha-scores.timer
     # Opt-In 유닛 2종은 별도 TIER_2 승인 전까지 반드시 비활성 상태를 유지한다.
     systemctl --user disable --now gon-stock03-auto-arm.timer gon-stock03-alpha-forward-paper.timer 2>/dev/null || true
   '
   ```

---

### 3단계: 로컬 PC OpenSSH 루프백 터널(`gon-stock03-tunnel.service`) 전환

```bash
install -d -m 0700 ~/.config/systemd/user
install -m 0600 deploy/systemd/local-tunnel/gon-stock03-tunnel.service ~/.config/systemd/user/gon-stock03-tunnel.service
systemctl --user daemon-reload
systemctl --user enable --now gon-stock03-tunnel.service
systemctl --user status --no-pager gon-stock03-tunnel.service
```

---

## 3. 컷오버 직후 6대 차등 스모크 검증 (Differential Smoke Suite)

컷오버 직후 아래 **6대 검증이 전수 `PASS`**여야 전환 완료로 판정한다.

1. **듀얼 루프백 헬스 및 첫 기동 `disarmed` 유지 확인**:
   ```bash
   curl -fsS -H 'Host: 127.0.0.1:4304' http://127.0.0.1:4304/api/readyz | jq -e '.ok == true and .status == "ready"'
   curl -fsS -H 'Host: 127.0.0.1:4303' http://127.0.0.1:4303/api/readyz | jq -e '.ok == true and .status == "ready"'
   curl -fsS -H 'Host: 127.0.0.1:4304' http://127.0.0.1:4304/api/autopilot | jq -e '.armed == false and .phase == "disarmed"'
   ```

2. **`/proc/PID/environ` 시크릿 노출 `0건` 확인 (메인 PID 및 `docker exec` 자식 PID)**:
   ```bash
   ssh gon@192.168.0.5 '
     cd /data/gon-stock03
     docker compose -f docker-compose.yml -f docker-compose.live-paper.yml exec -T gon-stock03 \
       node -e "const fs=require(\"node:fs\");for(const p of[\"/proc/1/environ\",\"/proc/self/environ\"]){const entries=fs.readFileSync(p,\"utf8\").split(\"\\0\").filter(Boolean);const leaked=entries.filter(e=>/^(KIS_|INFISICAL_|OPENDART_|FRED_|GON_STOCK_ALERT_)/.test(e));if(leaked.length>0){console.error(\"LEAKED_KEYS\",p,leaked.map(x=>x.split(\"=\")[0]));process.exit(1);}}console.log(\"ENVIRON_ZERO_SECRETS_OK\");"
   '
   ```

3. **홈서버 비-루프백(`0.0.0.0`) 포트 노출 `0건` 및 격리 브리지(`br-gonstocklp`) 확인**:
   ```bash
   ssh gon@192.168.0.5 '
     ss -tlnH "( sport = :4303 or sport = :4304 )" | awk "{print \$4}"
     ip link show br-gonstocklp >/dev/null && echo "BRIDGE_OK"
   '
   ```
   - 리스닝 주소가 오직 `127.0.0.1:4303` 및 `127.0.0.1:4304`뿐이고 `0.0.0.0` 또는 `*:4303`/`4304`가 `0건`이어야 한다.

4. **KIS 모의투자(VTS) 연결 상태 및 이관 원장 레코드 일치 확인**:
   ```bash
   curl -fsS -H 'Host: 127.0.0.1:4304' http://127.0.0.1:4304/api/state | jq '{phase: .status.phase, kisConfigured: .connection.configured, environment: .connection.environment}'
   ```
   - `phase: "ready"`, `kisConfigured: true`, `environment: "kis-paper"` 확인.

5. **컨테이너 온라인 SQLite 백업 및 격리 사본 복원 리허설(`gon-stock03-backup.service`) 단발 실행 확인**:
   ```bash
   ssh gon@192.168.0.5 'systemctl --user start gon-stock03-backup.service && journalctl --user -u gon-stock03-backup.service -n 5 --no-pager'
   ```
   - `sqlite_backup_completed` 및 `sqlite_backup_verified` 이벤트가 모두 출력되고 종료 코드가 `0`이어야 한다.

6. **로컬 PC OpenSSH 터널 응답 및 `Conflicts=gon-stock03.service` 이중 기동 방어 확인**:
   ```bash
   systemctl --user is-active gon-stock03-tunnel.service
   systemctl --user is-enabled gon-stock03.service || true
   curl -fsS http://127.0.0.1:4303/guide >/dev/null && echo "LOCAL_TUNNEL_UI_OK"
   ```
   - `gon-stock03-tunnel.service`가 `active`, 로컬 `gon-stock03.service`는 `disabled`/`inactive` 상태이며 `http://127.0.0.1:4303` UI가 정상 응답해야 한다.

---

## 4. `17:00 KST` `EGW00133` KIS 토큰 발급 쿨다운 유의사항

1. **원인 및 격리 설계 배경**:
   - 홈서버의 `gon-stock03-ai-alpha-scores.service`(평일 `17:00 KST`)는 라이브 원장·컨테이너 런타임 보호를 위해 `/data/gon-stock03/volumes/state`를 `InaccessiblePaths=-`로 커널 차단하고, 호스트 독립 경로 `XDG_STATE_HOME=%h/.local/state`를 사용한다(KIS IPC 경로 오버라이드 미사용).
   - 인증 자격증명은 단일 SSOT인 `/data/gon-stock03/volumes/secrets/infisical-auth.json`을 읽기 전용으로 공유하지만, 컨테이너 내부(`XDG_STATE_HOME=/app/volumes/state`)와 호스트 `17:00 KST` 배치(`XDG_STATE_HOME=%h/.local/state`)는 서로 분리된 KIS IPC 토큰 캐시(`kis-ipc.sqlite`)를 가진다.
2. **운영 수칙**:
   - KIS VTS `/oauth2/tokenP` 엔드포인트는 동일 앱키에 대해 **1분당 1회 발급 제한(`EGW00133`)**을 적용한다.
   - 컨테이너가 상시 기동 중인 일반 평일에는 컨테이너가 장전/장중 발급받은 토큰(유효기간 24시간)을 캐시 재사용하므로 `17:00 KST`에 `tokenP`를 호출하지 않아 충돌이 발생하지 않는다.
   - 단, **`16:59 ~ 17:00 KST` 직전에 컨테이너를 새로 재기동하거나 최초 잔고 조회로 컨테이너가 `tokenP`를 방금 발급한 경우**, `17:00:00 KST`에 기동한 호스트 `ai-alpha-scores` 배치와 60초 쿨다운이 겹쳐 `EGW00133`이 발생할 수 있다.
   - 따라서 **평일 `16:55 ~ 17:05 KST` 구간에는 컨테이너 재기동 및 컷오버 최초 기동을 피하고**, 컷오버는 `16:55 KST` 이전 또는 `17:10 KST` 이후에 수행한다.

---

## 5. 1분 무손실 원복(Rollback) 절차

컷오버 스모크 실패 또는 긴급 장애 발생 시 아래 순서로 **1분 이내**에 로컬 PC 단독 운영 상태로 무손실 원복한다.

1. **로컬 SSH 터널 중지**:
   ```bash
   systemctl --user disable --now gon-stock03-tunnel.service
   ```

2. **홈서버 `live_paper` 컨테이너 안전 정지 및 홈서버 타이머 비활성화**:
   ```bash
   ssh gon@192.168.0.5 '
     set -euo pipefail
     systemctl --user disable --now \
       gon-stock03-backup.timer \
       gon-stock03-ai-alpha-scores.timer \
       gon-stock03-auto-arm.timer \
       gon-stock03-alpha-forward-paper.timer 2>/dev/null || true
     cd /data/gon-stock03
     # 컨테이너 기동 중 원장 변경분이 있었다면 정지 전 온라인 백업 1회 확보
     docker compose -f docker-compose.yml -f docker-compose.live-paper.yml exec -T gon-stock03 \
       node --import tsx scripts/backup-sqlite.ts --and-verify \
       --data-dir /app/data/ledger --backup-dir /app/volumes/backups \
       --live-data-dir /app/data/ledger --temp-dir /app/volumes/state/rehearsal || true
     docker compose -f docker-compose.yml -f docker-compose.live-paper.yml down
   '
   ```

3. **(원장 변경분이 발생한 경우에만) 홈서버 최신 검증 스냅샷 역이관 · 무변경 즉시 원복이면 기존 로컬 원장 유지**:
   - 컷오버 직후 주문·설정 변경 없이 즉시 원복하는 경우 로컬 `~/.local/share/gon-stock03/data/workspace.sqlite`가 이미 최신 상태이므로 파일 덮어쓰기 없이 바로 4번으로 진행한다.
   - 홈서버에서 신규 상태 변경이 커밋된 뒤 원복하는 경우에만 홈서버 최신 `volumes/backups/snapshot-*`의 `workspace.sqlite`(`PRAGMA integrity_check` 통과본)를 로컬 임시 경로로 `scp` 후 `prod-ctl.ts` 복원 절차로 반영한다.

4. **로컬 `gon-stock03.service` 및 로컬 정기 타이머 재활성화 + 헬스 확인**:
   ```bash
   systemctl --user enable --now gon-stock03.service
   systemctl --user enable --now gon-stock03-backup.timer gon-stock03-ai-alpha-scores.timer
   curl -fsS -H 'Host: 127.0.0.1:4304' http://127.0.0.1:4304/api/readyz | jq -e '.ok == true and .status == "ready"'
   ```
