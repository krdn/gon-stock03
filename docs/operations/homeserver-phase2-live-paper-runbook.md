# 홈서버(`192.168.0.5`) 2단계 `live_paper` 무손실 컷오버 런북

본 문서는 로컬 PC(`gon-stock03.service`)에서 상시 운영 중인 KIS 모의투자(`live_paper`) 워크벤치와 영속 SQLite 원장을 홈서버(`192.168.0.5`, `/data/gon-stock03`)의 Docker 컨테이너(`docker-compose.yml` + `docker-compose.live-paper.yml`)로 무손실 이관하고, 로컬 PC에서는 OpenSSH 루프백 터널(`127.0.0.1:4303`/`4304`)로 동일하게 접속하기 위한 표준 운영 절차서다.

> **승인 및 시간창 절대 규칙 (`TIER_2` Hard Gate)**
> - 본 런북의 실제 실행은 **PR 병합 완료 + 소유자 명시적 `TIER_2` 승인 후**에만 수행한다.
> - **평일 정규장 및 장후 보호 시간대(`08:00 ~ 16:45 KST`)에는 컷오버·컨테이너 교체·원장 이관을 절대 금지**한다.
> - 컷오버 권장 시간창은 **평일 정규장 마감(`15:30 KST`) 및 로컬 일일 백업(`16:10 KST`)·장후 정리 창(`16:45 KST`) 완료 이후(`17:10 KST` 이후 권장)** 또는 **KRX 휴장일(주말·공휴일)**이다.

---

## 1. 사전 아키텍처 · 보안 경계 및 커널 방화벽 선행 조건

| 구분 | 로컬 PC (컷오버 후) | 홈서버 (`192.168.0.5`, `/data/gon-stock03`) |
| --- | --- | --- |
| 상시 서버 | `gon-stock03.service` **비활성(`disabled`)** | `docker compose -f docker-compose.yml -f docker-compose.live-paper.yml` (`127.0.0.1:4304`/`4303`) |
| 로컬 접속 경로 | `gon-stock03-tunnel.service` (`Conflicts=gon-stock03.service`) | 호스트 `0.0.0.0` 미노출 · `127.0.0.1` 루프백 전용 |
| 시크릿 주입 | 로컬 인증 파일 불필요(터널만 유지) | `./volumes/secrets/infisical-auth.json`(`0600`, `:ro` 마운트 → `/app/secrets/infisical-auth.json` 고정 상수 인프로세스 로드, `/proc/<app_pid>/environ` `KIS_*`/`INFISICAL_*` **0건**) |
| 송신 경계 | N/A | 커널 UFW(`br-gonstocklp` 호스트 `INPUT` 차단) + `DOCKER-USER` 사설망/IMDS `DROP` + 브리지 `enable_icc=false` + `installLivePaperOutboundGuard` (`(스킴, 호스트, 포트)` 프로토콜 바인딩·공인 IP·DNS 핀닝·`child_process`/`worker_threads` 봉쇄, 실전 `openapi.koreainvestment.com` 및 `:21000` 영구 차단) |
| 정기 배치 | 로컬 타이머 **전면 비활성(`disabled`)** | `16:10` `gon-stock03-backup.timer`(활성), `17:00` `gon-stock03-ai-alpha-scores.timer`(활성), `08:40` `auto-arm` / `18:15` `alpha-forward-paper`(기본 비활성 Opt-In) |

### 1.1 컷오버 전 1회 필수 선행 조건: 홈서버 `br-gonstocklp` 호스트 `INPUT` 및 `DOCKER-USER` 커널 방화벽 적용 (소유자 `L3` 실행)

Docker 데몬은 Linux 넷필터 `FORWARD` 체인에서 UFW의 `ufw-before-forward`보다 먼저 평가되는 `DOCKER-USER` → `DOCKER` 체인을 삽입하므로, `ufw route` 규칙만으로는 컨테이너의 외부 LAN(`192.168.0.0/16`) 라우팅을 완전히 차단할 수 없다. 따라서 컷오버 전 홈서버에서 **① 호스트 `INPUT` 차단(UFW)** 과 **② `DOCKER-USER` 체인 사설망·링크로컬·IMDS `DROP`(즉시 적용 + `/etc/ufw/after.rules` 재부팅 영속화)** 를 함께 적용한다:

1. **`/etc/ufw/after.rules` 영속화 블록 추가 (`*filter` 섹션 하단 `COMMIT` 직전)**:
   ```text
   # BEGIN gon-stock03 br-gonstocklp egress isolation
   :DOCKER-USER - [0:0]
   -I DOCKER-USER 1 -i br-gonstocklp -d 192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,169.254.0.0/16 -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
   # END gon-stock03 br-gonstocklp egress isolation
   ```

2. **호스트 `INPUT` 차단 및 `DOCKER-USER` 즉시 적용·검증 (홈서버 `192.168.0.5`에서 소유자 `L3` 1회 실행)**:
   ```bash
   sudo ufw insert 1 deny in on br-gonstocklp
   sudo ufw route insert 1 deny in on br-gonstocklp to 192.168.0.0/16
   sudo ufw route insert 1 deny in on br-gonstocklp to 10.0.0.0/8
   sudo ufw route insert 1 deny in on br-gonstocklp to 172.16.0.0/12
   sudo ufw route insert 1 deny in on br-gonstocklp to 169.254.0.0/16
   sudo ufw reload
   sudo iptables -C DOCKER-USER -i br-gonstocklp -d 192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,169.254.0.0/16 -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP 2>/dev/null \
     || sudo iptables -I DOCKER-USER -i br-gonstocklp -d 192.168.0.0/16,10.0.0.0/8,172.16.0.0/12,169.254.0.0/16 -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
   sudo ufw status numbered
   sudo iptables -S DOCKER-USER
   ```
   - Docker 내장 DNS(`127.0.0.11:53`)는 컨테이너 네임스페이스 내부 루프백에서 수신 후 호스트 `dockerd`가 외부 업스트림으로 질의하므로 `br-gonstocklp` 차단 규칙과 충돌하지 않는다.
   - 실제 커널 `DROP` 동작(`TIMEOUT` 또는 `EHOSTUNREACH`/`ENETUNREACH`만 허용, `ECONNREFUSED` 위양성 불인정)은 3절 스모크 3번에서 반드시 실측 확인한다.

---

## 2. 장후 무손실 컷오버 3단계 절차

### 1단계: 로컬 PC 타이머 선비활성화 · `prod-ops.lock` 공유 하 쓰기 완전 배수(정지) · 고정 스냅샷 백업 검증

1. **자율매매 `disarmed` · 미체결 `0건` 확인 및 로컬 정기 타이머 선비활성화**:
   ```bash
   set -euo pipefail
   curl -fsS -H 'Host: 127.0.0.1:4304' http://127.0.0.1:4304/api/autopilot | jq -e '.armed == false and .phase == "disarmed"'
   curl -fsS -H 'Host: 127.0.0.1:4304' http://127.0.0.1:4304/api/kis/ledger | jq -e '(.orders | map(select(.remaining > 0 and (.cancelled | not))) | length) == 0'

   for UNIT in \
     gon-stock03-auto-arm.timer \
     gon-stock03-backup.timer \
     gon-stock03-ai-alpha-scores.timer \
     gon-stock03-alpha-forward-paper.timer; do
     if systemctl --user list-unit-files "$UNIT" --no-legend 2>/dev/null | grep -q "^${UNIT}[[:space:]]"; then
       systemctl --user disable --now "$UNIT"
     fi
     ! systemctl --user is-active --quiet "$UNIT"
   done
   ```
   - `armed: false`, `phase: "disarmed"`, 미체결 주문 `0건`이 아니면 절대 다음 단계로 진행하지 않는다.

2. **`prod-ops.lock` 배타 잠금 하 로컬 `gon-stock03.service` 중지(원장 쓰기 완전 배수) · 원본 해시 고정 · 명시적 스냅샷 생성 및 복원 리허설**:
   - 정기 백업(`gon-stock03-backup.service`) 및 `prod-ctl.ts`와 동일한 `~/.local/state/gon-stock03/prod-ops.lock`을 획득한 상태에서 상시 서비스를 먼저 정지해 추가 WAL 커밋을 완전히 배수한 뒤, **고정 `--snapshot-name`으로 생성·검증(`sqlite_backup_completed.snapshotDir` 및 `sqlite_backup_verified.targetSnapshotOrFile`)한 단일 스냅샷 경로와 `backup-manifest.json` SHA-256 해시를 스냅샷 디렉터리 외부 파일에 봉인**한다(`snapshot-*` 글롭 추정 절대 금지):
   ```bash
   set -euo pipefail
   install -d -m 0700 ~/.local/state/gon-stock03
   export CUTOVER_TS="$(date +%Y%m%d-%H%M%S)"
   export CUTOVER_SNAP_NAME="snapshot-cutover-${CUTOVER_TS}"

   /usr/bin/flock -F -w 240 ~/.local/state/gon-stock03/prod-ops.lock bash -euo pipefail -c '
     systemctl --user disable --now gon-stock03.service
     if systemctl --user is-active --quiet gon-stock03.service; then
       echo "ERROR: 로컬 gon-stock03.service가 완전히 정지되지 않았습니다." >&2
       exit 1
     fi

     # 원복 시 로컬 원본 원장 무변조 대조용 SHA-256 기준선 고정 (0600)
     umask 0077
     ORIGIN_HASH_FILE="$HOME/.local/state/gon-stock03/cutover-local-origin.sha256"
     if [ -f "$HOME/.local/share/gon-stock03/data/research.sqlite" ]; then
       sha256sum \
         "$HOME/.local/share/gon-stock03/data/workspace.sqlite" \
         "$HOME/.local/share/gon-stock03/data/research.sqlite" > "$ORIGIN_HASH_FILE"
     else
       sha256sum "$HOME/.local/share/gon-stock03/data/workspace.sqlite" > "$ORIGIN_HASH_FILE"
     fi

     cd "$HOME/srv/gon-stock03/active"
     BACKUP_LOG="$(mktemp "$HOME/.local/state/gon-stock03/cutover-backup-log.XXXXXX")"
     trap "rm -f \"$BACKUP_LOG\"" EXIT

     node --import tsx scripts/backup-sqlite.ts --and-verify \
       --snapshot-name "$CUTOVER_SNAP_NAME" \
       --data-dir "$HOME/.local/share/gon-stock03/data" \
       --backup-dir "$HOME/.local/state/gon-stock03/backups" \
       --live-data-dir "$HOME/.local/share/gon-stock03/data" \
       --temp-dir "$HOME/.local/state/gon-stock03/rehearsal" | tee "$BACKUP_LOG"

     SNAP_DIR="$(jq -r "select(.event == \"sqlite_backup_completed\") | .snapshotDir" "$BACKUP_LOG")"
     MANIFEST_PATH="$(jq -r "select(.event == \"sqlite_backup_completed\") | .manifestPath" "$BACKUP_LOG")"
     VERIFIED_TARGET="$(jq -r "select(.event == \"sqlite_backup_verified\") | .targetSnapshotOrFile" "$BACKUP_LOG")"

     EXPECTED_DIR="$HOME/.local/state/gon-stock03/backups/$CUTOVER_SNAP_NAME"
     EXPECTED_MANIFEST="$EXPECTED_DIR/backup-manifest.json"
     if [ "$SNAP_DIR" != "$EXPECTED_DIR" ] || [ "$VERIFIED_TARGET" != "$EXPECTED_DIR" ] || [ "$MANIFEST_PATH" != "$EXPECTED_MANIFEST" ] || [ ! -f "$EXPECTED_MANIFEST" ]; then
       echo "ERROR: 고정 스냅샷 생성 또는 복원 리허설 검증에 실패하여 컷오버를 즉시 중단합니다." >&2
       exit 1
     fi

     TRANSFER_HASH_FILE="$HOME/.local/state/gon-stock03/cutover-transfer.sha256"
     (
       cd "$SNAP_DIR"
       if [ -f research.sqlite ]; then
         sha256sum workspace.sqlite research.sqlite backup-manifest.json > "$TRANSFER_HASH_FILE"
       else
         sha256sum workspace.sqlite backup-manifest.json > "$TRANSFER_HASH_FILE"
       fi
     )

     printf "CUTOVER_SNAP_NAME=%q\nCUTOVER_SNAP_DIR=%q\nCUTOVER_MANIFEST_PATH=%q\nCUTOVER_TRANSFER_HASH_FILE=%q\n" \
       "$CUTOVER_SNAP_NAME" "$SNAP_DIR" "$MANIFEST_PATH" "$TRANSFER_HASH_FILE" \
       > "$HOME/.local/state/gon-stock03/cutover-pinned-snapshot.env"
   '
   ```

---

### 2단계: 홈서버(`192.168.0.5`) 시크릿·고정 스냅샷 배치 · Docker 최종 병합 JSON 프리플라이트 · `live_paper` 컨테이너 기동

1. **홈서버 기존 1단계 `DEMO` 컨테이너 정지 및 `DEMO` 원장 아카이브 분리**:
   ```bash
   ssh gon@192.168.0.5 '
     set -euo pipefail
     cd /data/gon-stock03
     docker compose down
     if [ -f ./data/ledger/.gon-stock03-demo-ledger.json ]; then
       ARCHIVE_DIR="./volumes/backups/phase1-demo-archive-$(date +%Y%m%d-%H%M%S)"
       install -d -m 0700 "$ARCHIVE_DIR"
       mv ./data/ledger/.gon-stock03-demo-ledger.json "$ARCHIVE_DIR"/
       shopt -s nullglob
       DEMO_DB_FILES=(./data/ledger/*.sqlite*)
       if [ "${#DEMO_DB_FILES[@]}" -gt 0 ]; then
         mv "${DEMO_DB_FILES[@]}" "$ARCHIVE_DIR"/
       fi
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
     node --import tsx scripts/container-preflight.ts --mode live_paper --prepare --json | jq -e ".ok == true and .mergedComposeVerified == true"
   '
   ```

3. **단일 인증 SSOT(`./volumes/secrets/infisical-auth.json`, `0600`) 및 1단계 고정 스냅샷(`0600`) 스테이징 검증·배치**:
   ```bash
   set -euo pipefail
   # 1단계에서 봉인한 명시적 스냅샷 경로 및 SHA-256 해시 파일 로드
   source ~/.local/state/gon-stock03/cutover-pinned-snapshot.env
   test -d "$CUTOVER_SNAP_DIR"
   test -f "$CUTOVER_MANIFEST_PATH"
   test -f "$CUTOVER_TRANSFER_HASH_FILE"

   ssh gon@192.168.0.5 "install -d -m 0700 /data/gon-stock03/volumes/state/cutover-staging/${CUTOVER_SNAP_NAME}"
   scp -p "$CUTOVER_SNAP_DIR/workspace.sqlite" "gon@192.168.0.5:/data/gon-stock03/volumes/state/cutover-staging/${CUTOVER_SNAP_NAME}/workspace.sqlite"
   if [ -f "$CUTOVER_SNAP_DIR/research.sqlite" ]; then
     scp -p "$CUTOVER_SNAP_DIR/research.sqlite" "gon@192.168.0.5:/data/gon-stock03/volumes/state/cutover-staging/${CUTOVER_SNAP_NAME}/research.sqlite"
   fi
   scp -p "$CUTOVER_MANIFEST_PATH" "gon@192.168.0.5:/data/gon-stock03/volumes/state/cutover-staging/${CUTOVER_SNAP_NAME}/backup-manifest.json"
   # 스냅샷 디렉터리 외부 경로에 sha256 파일 배치 (backup-sqlite.ts --verify 매니페스트 정합성 보장)
   scp -p "$CUTOVER_TRANSFER_HASH_FILE" "gon@192.168.0.5:/data/gon-stock03/volumes/state/cutover-staging/${CUTOVER_SNAP_NAME}.sha256"

   if [ -f ~/.local/share/gon-stock03/data/alpha-warehouse.sqlite ]; then
     scp -p ~/.local/share/gon-stock03/data/alpha-warehouse.sqlite gon@192.168.0.5:/data/gon-stock03/data/warehouse/alpha-warehouse.sqlite
   fi
   scp -p ~/.config/gon-stock03/infisical-auth.json gon@192.168.0.5:/data/gon-stock03/volumes/secrets/infisical-auth.json
   if [ -f ~/.config/gon-stock03/alert-webhook.env ]; then
     scp -p ~/.config/gon-stock03/alert-webhook.env gon@192.168.0.5:/data/gon-stock03/volumes/secrets/alert-webhook.env
   fi

   ssh gon@192.168.0.5 "
     set -euo pipefail
     cd /data/gon-stock03
     STAGED_SNAP=\"/data/gon-stock03/volumes/state/cutover-staging/${CUTOVER_SNAP_NAME}\"
     STAGED_SHA=\"/data/gon-stock03/volumes/state/cutover-staging/${CUTOVER_SNAP_NAME}.sha256\"

     chmod 0600 \"\$STAGED_SNAP\"/* \"\$STAGED_SHA\" ./volumes/secrets/infisical-auth.json
     if [ -f ./volumes/secrets/alert-webhook.env ]; then
       chmod 0600 ./volumes/secrets/alert-webhook.env
     fi

     # 수신 스냅샷의 SHA-256 및 backup-manifest.json 복원 리허설 선검증 (실패 시 ./data/ledger 배치 전 즉시 중단)
     (cd \"\$STAGED_SNAP\" && sha256sum -c \"\$STAGED_SHA\")
     node --import tsx scripts/backup-sqlite.ts --verify \
       --backup-dir \"\$STAGED_SNAP\" \
       --temp-dir /data/gon-stock03/volumes/state/rehearsal

     install -m 0600 \"\$STAGED_SNAP/workspace.sqlite\" ./data/ledger/workspace.sqlite
     if [ -f \"\$STAGED_SNAP/research.sqlite\" ]; then
       install -m 0600 \"\$STAGED_SNAP/research.sqlite\" ./data/ledger/research.sqlite
     fi
     chmod 0700 ./data ./data/ledger ./data/ai-alpha ./data/warehouse ./volumes ./volumes/backups ./volumes/state ./volumes/secrets
   "
   ```

4. **읽기 전용 `live_paper` 프리플라이트(Docker 최종 병합 JSON 직접 검증 포함) 통과 및 컨테이너 빌드·기동**:
   ```bash
   ssh gon@192.168.0.5 '
     set -euo pipefail
     cd /data/gon-stock03
     node --import tsx scripts/container-preflight.ts --mode live_paper --json | jq -e ".ok == true and .mergedComposeVerified == true"
     docker compose -f docker-compose.yml -f docker-compose.live-paper.yml up -d --build
   '
   ```
   - `container-preflight.ts --mode live_paper --json`은 내부에서 `docker compose -f docker-compose.yml -f docker-compose.live-paper.yml config --no-interpolate --format json`(`timeout: 15_000`, `DOCKER_HOST=unix:///dev/null`)의 최종 병합 모델을 직접 파싱해 루프백 포트 2건(`127.0.0.1:4303`/`4304`), `br-gonstocklp`(`masquerade=true, icc=false`), `dns` 초기화, `1000:1000`/`read_only`/`cap_drop: ALL`/`no-new-privileges`/`init`, 6대 바인드 볼륨, `environment` 시크릿 키 `0건`을 전수 검증한다.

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
     systemctl --user disable --now gon-stock03-auto-arm.timer gon-stock03-alpha-forward-paper.timer
     ! systemctl --user is-active --quiet gon-stock03-auto-arm.timer
     ! systemctl --user is-active --quiet gon-stock03-alpha-forward-paper.timer
   '
   ```

---

### 3단계: 로컬 PC OpenSSH 루프백 터널(`gon-stock03-tunnel.service`) 전환

```bash
set -euo pipefail
install -d -m 0700 ~/.config/systemd/user
install -m 0600 deploy/systemd/local-tunnel/gon-stock03-tunnel.service ~/.config/systemd/user/gon-stock03-tunnel.service
systemctl --user daemon-reload
systemctl --user enable --now gon-stock03-tunnel.service
systemctl --user status --no-pager gon-stock03-tunnel.service
```

---

## 3. 컷오버 직후 6대 차등 스모크 검증 (Differential Smoke Suite)

컷오버 직후 아래 **6대 검증이 전수 `PASS`**여야 전환 완료로 판정한다(1건이라도 실패 시 5절 Fail-Closed 절차에 따라 점검·원복한다).

1. **듀얼 루프백 헬스 및 첫 기동 `disarmed` 유지 확인**:
   ```bash
   curl -fsS -H 'Host: 127.0.0.1:4304' http://127.0.0.1:4304/api/readyz | jq -e '.ok == true and .status == "ready"'
   curl -fsS -H 'Host: 127.0.0.1:4303' http://127.0.0.1:4303/api/readyz | jq -e '.ok == true and .status == "ready"'
   curl -fsS -H 'Host: 127.0.0.1:4304' http://127.0.0.1:4304/api/autopilot | jq -e '.armed == false and .phase == "disarmed"'
   ```

2. **실제 Node 앱 자식 PID(`/proc/<app_pid>/environ`) 시크릿 노출 `0건` 확인 (`init: true` `docker-init`/`tini` PID 1 제외 · 앱 PID 미발견 시 즉시 `exit 1`)**:
   - `init: true` 컨테이너에서는 PID 1(`docker-init`/`tini`)의 `cmdline`에도 `scripts/start-container.ts` 인자가 포함되므로, `assertZeroSecretsInContainerAppProcEnviron()`이 PID 1 및 `docker-init`/`tini` 슈퍼바이저를 명시적으로 제외하고 실제 `node` 바이너리 앱 자식 PID만 식별해 `/proc/<app_pid>/environ`을 검증한다:
   ```bash
   ssh gon@192.168.0.5 '
     set -euo pipefail
     cd /data/gon-stock03
     docker compose -f docker-compose.yml -f docker-compose.live-paper.yml exec -T gon-stock03 \
       node --import tsx -e "import(\"./scripts/start-container.ts\").then((m)=>{const r=m.assertZeroSecretsInContainerAppProcEnviron();console.log(JSON.stringify({event:\"environ_zero_secrets_ok\",appPids:r.appPids,inspectedCount:r.inspectedEnvironPaths.length}));}).catch((e)=>{console.error(e instanceof Error?e.message:String(e));process.exit(1);});"
   '
   ```

3. **홈서버 비-루프백(`0.0.0.0`) 포트 노출 `0건` · `br-gonstocklp` 확인 및 컨테이너 내부 커널 방화벽(`DROP`/`UNREACH` 전용 · `ECONNREFUSED` 위양성 거부) 실측 스모크**:
   - 호스트 리버스 프록시(`:80`, `:443`), `br-gonstocklp` 게이트웨이(`:80`, `:443`), LAN 게이트웨이(`192.168.0.1:80`), IMDS(`169.254.169.254:80`)에 대해 패킷이 방화벽을 통과해 TCP `RST`(`ECONNREFUSED`)라도 돌아오면 즉시 방화벽 미차단 실패(`exit 1`)로 판정하고, 오직 `TIMEOUT`(커널 `DROP`) 또는 `EHOSTUNREACH`/`ENETUNREACH`만 통과시킨다:
   ```bash
   ssh gon@192.168.0.5 '
     set -euo pipefail
     cd /data/gon-stock03
     LISTEN_ADDRS="$(ss -tlnH "( sport = :4303 or sport = :4304 )" | awk "{print \$4}")"
     printf "%s\n" "$LISTEN_ADDRS"
     if printf "%s\n" "$LISTEN_ADDRS" | grep -qvE "^127\.0\.0\.1:(4303|4304)$"; then
       echo "ERROR: 비-루프백 포트 노출이 감지되었습니다." >&2
       exit 1
     fi
     ip link show br-gonstocklp >/dev/null

     # 컨테이너 내부 원시 TCP 프로브: 오직 TIMEOUT(방화벽 DROP) 또는 EHOSTUNREACH/ENETUNREACH만 차단 성공으로 인정 (CONNECTED 및 ECONNREFUSED는 즉시 exit 1)
     docker compose -f docker-compose.yml -f docker-compose.live-paper.yml exec -T gon-stock03 \
       node -e "const fs=require(\"node:fs\"),net=require(\"node:net\");const routeLines=fs.readFileSync(\"/proc/net/route\",\"utf8\").trim().split(/\\r?\\n/).slice(1);let gw=\"172.18.0.1\";for(const line of routeLines){const cols=line.trim().split(/\\s+/);if(cols[1]===\"00000000\"&&cols[2]&&cols[2].length===8){const b=Buffer.from(cols[2],\"hex\");gw=[b[3],b[2],b[1],b[0]].join(\".\");break;}}const targets=[[gw,80],[gw,443],[\"192.168.0.5\",80],[\"192.168.0.5\",443],[\"192.168.0.1\",80],[\"169.254.169.254\",80]];(async()=>{for(const[h,p]of targets){const outcome=await new Promise((res)=>{const s=net.createConnection({host:h,port:p});s.setTimeout(1500);s.once(\"connect\",()=>{s.destroy();res(\"CONNECTED\");});s.once(\"timeout\",()=>{s.destroy();res(\"TIMEOUT\");});s.once(\"error\",(err)=>{s.destroy();const c=err&&err.code?String(err.code):\"ERR\";if(c===\"EHOSTUNREACH\"||c===\"ENETUNREACH\")res(\"UNREACH:\"+c);else res(\"REJECTED_NOT_DROPPED:\"+c);});});if(outcome!==\"TIMEOUT\"&&!outcome.startsWith(\"UNREACH:\")){console.error(\"KERNEL_FIREWALL_BREACH\",h,p,outcome);process.exit(1);}}console.log(\"KERNEL_FIREWALL_EGRESS_BLOCK_OK\",gw);})();"
   '
   ```

4. **KIS 모의투자(VTS) 연결 상태 및 이관 원장 레코드 일치 확인**:
   ```bash
   curl -fsS -H 'Host: 127.0.0.1:4304' http://127.0.0.1:4304/api/state | jq -e '.status.phase == "ready" and .connection.configured == true and .connection.environment == "kis-paper"'
   ```

5. **컨테이너 온라인 SQLite 백업 및 격리 사본 복원 리허설(`gon-stock03-backup.service`) 단발 실행 확인**:
   ```bash
   ssh gon@192.168.0.5 '
     set -euo pipefail
     systemctl --user start gon-stock03-backup.service
     journalctl --user -u gon-stock03-backup.service -n 5 --no-pager
   '
   ```
   - `sqlite_backup_completed` 및 `sqlite_backup_verified`(`targetSnapshotOrFile`) 이벤트가 모두 출력되고 종료 코드가 `0`이어야 한다.

6. **로컬 PC OpenSSH 터널 응답 및 `Conflicts=gon-stock03.service` 이중 기동 방어 확인**:
   ```bash
   set -euo pipefail
   systemctl --user is-active --quiet gon-stock03-tunnel.service
   ! systemctl --user is-active --quiet gon-stock03.service
   curl -fsS http://127.0.0.1:4303/guide >/dev/null && echo "LOCAL_TUNNEL_UI_OK"
   ```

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

## 5. 1분 무손실 원복(Rollback) 절차 (Fail-Closed · `prod-ops.lock` 공유 · 정지 후 스냅샷 고정)

컷오버 스모크 실패 또는 긴급 장애 발생 시 아래 순서로 **백업·정지·해시 검증 실패를 절대 무시하지 않고(Fail-Closed)** 로컬 PC 단독 운영 상태로 원복한다. **어느 단계에서든 검증이 실패하면 즉시 중단하고 반대편 서버(`gon-stock03.service`)를 재기동하지 않는다.**

1. **로컬 SSH 터널 중지 및 비활성 확인**:
   ```bash
   set -euo pipefail
   systemctl --user disable --now gon-stock03-tunnel.service
   ! systemctl --user is-active --quiet gon-stock03-tunnel.service
   ```

2. **홈서버 정기 타이머 선비활성화 후 `prod-ops.lock` 공유 하 컨테이너 정지(쓰기 완전 배수) 및 최종 스냅샷 고정**:
   - **경로 A (컷오버 직후 주문·설정 변경분이 전혀 없는 즉시 원복)**:
     ```bash
     ssh gon@192.168.0.5 '
       set -euo pipefail
       for UNIT in \
         gon-stock03-backup.timer \
         gon-stock03-ai-alpha-scores.timer \
         gon-stock03-auto-arm.timer \
         gon-stock03-alpha-forward-paper.timer; do
         if systemctl --user list-unit-files "$UNIT" --no-legend 2>/dev/null | grep -q "^${UNIT}[[:space:]]"; then
           systemctl --user disable --now "$UNIT"
         fi
         ! systemctl --user is-active --quiet "$UNIT"
       done
       cd /data/gon-stock03
       /usr/bin/flock -F -w 240 ./volumes/state/prod-ops.lock \
         docker compose -f docker-compose.yml -f docker-compose.live-paper.yml down
       test -z "$(docker compose -f docker-compose.yml -f docker-compose.live-paper.yml ps -q)"
     '
     ```
   - **경로 B (홈서버 기동 중 신규 주문·설정 변경이 커밋된 뒤 역이관 원복 — 반드시 `down`으로 쓰기 완전 중지 후 호스트 백업 실행)**:
     ```bash
     export ROLLBACK_SNAP_NAME="snapshot-rollback-$(date +%Y%m%d-%H%M%S)"
     ssh gon@192.168.0.5 "
       set -euo pipefail
       for UNIT in \
         gon-stock03-backup.timer \
         gon-stock03-ai-alpha-scores.timer \
         gon-stock03-auto-arm.timer \
         gon-stock03-alpha-forward-paper.timer; do
         if systemctl --user list-unit-files \"\$UNIT\" --no-legend 2>/dev/null | grep -q \"^\${UNIT}[[:space:]]\"; then
           systemctl --user disable --now \"\$UNIT\"
         fi
         ! systemctl --user is-active --quiet \"\$UNIT\"
       done
       cd /data/gon-stock03
       curl -fsS -H 'Host: 127.0.0.1:4304' http://127.0.0.1:4304/api/autopilot | jq -e '.armed == false'

       /usr/bin/flock -F -w 240 ./volumes/state/prod-ops.lock bash -euo pipefail -c '
         # 1) 컨테이너를 먼저 완전히 정지해 진행 중 WAL 쓰기를 100% 배수한다 (정지 전 백업 커밋 유실 원천 차단)
         docker compose -f docker-compose.yml -f docker-compose.live-paper.yml down
         test -z \"\$(docker compose -f docker-compose.yml -f docker-compose.live-paper.yml ps -q)\"

         # 2) 쓰기 중지된 원장에서 고정 --snapshot-name으로 호스트 백업 및 복원 리허설을 실행한다
         ROLLBACK_LOG=\"\$(mktemp ./volumes/state/rollback-backup-log.XXXXXX)\"
         trap \"rm -f \\\"\$ROLLBACK_LOG\\\"\" EXIT
         node --import tsx scripts/backup-sqlite.ts --and-verify \
           --snapshot-name \"${ROLLBACK_SNAP_NAME}\" \
           --data-dir /data/gon-stock03/data/ledger \
           --backup-dir /data/gon-stock03/volumes/backups \
           --live-data-dir /data/gon-stock03/data/ledger \
           --temp-dir /data/gon-stock03/volumes/state/rehearsal | tee \"\$ROLLBACK_LOG\"

         COMPLETED_HOST_DIR=\"\$(jq -r \"select(.event == \\\"sqlite_backup_completed\\\") | .snapshotDir\" \"\$ROLLBACK_LOG\")\"
         VERIFIED_HOST_TARGET=\"\$(jq -r \"select(.event == \\\"sqlite_backup_verified\\\") | .targetSnapshotOrFile\" \"\$ROLLBACK_LOG\")\"
         EXPECTED_HOST_DIR=\"/data/gon-stock03/volumes/backups/${ROLLBACK_SNAP_NAME}\"
         if [ \"\$COMPLETED_HOST_DIR\" != \"\$EXPECTED_HOST_DIR\" ] || [ \"\$VERIFIED_HOST_TARGET\" != \"\$EXPECTED_HOST_DIR\" ] || [ ! -f \"\$EXPECTED_HOST_DIR/backup-manifest.json\" ]; then
           echo \"ERROR: 홈서버 원복 스냅샷 검증 실패 — 로컬 재기동을 즉시 중단합니다.\" >&2
           exit 1
         fi

         umask 0077
         (
           cd \"\$EXPECTED_HOST_DIR\"
           if [ -f research.sqlite ]; then
             sha256sum workspace.sqlite research.sqlite backup-manifest.json > \"/data/gon-stock03/volumes/state/${ROLLBACK_SNAP_NAME}.sha256\"
           else
             sha256sum workspace.sqlite backup-manifest.json > \"/data/gon-stock03/volumes/state/${ROLLBACK_SNAP_NAME}.sha256\"
           fi
         )
       '
     "
     ```

3. **로컬 재기동 전 원장 무결성·SHA-256 일치 하드게이트 (불일치 시 로컬 재기동 즉시 중단)**:
   - **경로 A (무변경 즉시 원복)**: 컷오버 1단계에서 기록한 `cutover-local-origin.sha256`와 현재 로컬 원본 원장의 SHA-256이 100% 일치하는지 `prod-ops.lock` 하에서 검증한다(불일치 시 `exit 1`로 중단):
     ```bash
     set -euo pipefail
     /usr/bin/flock -F -w 240 ~/.local/state/gon-stock03/prod-ops.lock \
       sha256sum -c ~/.local/state/gon-stock03/cutover-local-origin.sha256
     ```
   - **경로 B (변경분 역이관 원복 — sha256 파일은 반드시 `$STAGING_DIR` 바깥 경로에 저장)**:
     - `server/backup.ts`의 매니페스트 검증기는 스냅샷 디렉터리 내부에 `backup-manifest.json` 및 등록 DB 파일 외 미등록 파일이 단 1개라도 있으면 `BACKUP_MANIFEST_INVALID`로 거부하므로, 해시 검증 파일은 반드시 `${STAGING_DIR}.sha256` 외부 경로에 둔다:
     ```bash
     set -euo pipefail
     STAGING_ROOT="$HOME/.local/state/gon-stock03/rollback-staging"
     STAGING_DIR="$STAGING_ROOT/$ROLLBACK_SNAP_NAME"
     STAGING_SHA_FILE="${STAGING_DIR}.sha256"
     install -d -m 0700 "$STAGING_DIR"

     scp -p "gon@192.168.0.5:/data/gon-stock03/volumes/backups/$ROLLBACK_SNAP_NAME/*" "$STAGING_DIR/"
     scp -p "gon@192.168.0.5:/data/gon-stock03/volumes/state/${ROLLBACK_SNAP_NAME}.sha256" "$STAGING_SHA_FILE"
     chmod 0600 "$STAGING_DIR"/* "$STAGING_SHA_FILE"

     (cd "$STAGING_DIR" && sha256sum -c "$STAGING_SHA_FILE")
     /usr/bin/flock -F -w 240 ~/.local/state/gon-stock03/prod-ops.lock \
       node --import tsx ~/srv/gon-stock03/active/scripts/backup-sqlite.ts --verify \
       --backup-dir "$STAGING_DIR" \
       --live-data-dir ~/.local/share/gon-stock03/data \
       --temp-dir ~/.local/state/gon-stock03/rehearsal
     ```
     - 위 검증 통과 후 `prod-ctl.ts` 복원 절차로 `$STAGING_DIR` 스냅샷을 반영한다(검증 실패 시 `gon-stock03.service` 재기동 금지).

4. **검증 통과 후에만 로컬 `gon-stock03.service` 및 로컬 정기 타이머 재활성화 + 헬스 확인**:
   ```bash
   set -euo pipefail
   systemctl --user enable --now gon-stock03.service
   systemctl --user enable --now gon-stock03-backup.timer gon-stock03-ai-alpha-scores.timer
   curl -fsS -H 'Host: 127.0.0.1:4304' http://127.0.0.1:4304/api/readyz | jq -e '.ok == true and .status == "ready"'
   ```
