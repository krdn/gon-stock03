# Orca 개발 서버 실행 및 테스트 가이드

| 포트 | 역할 |
| --- | --- |
| `4303` / `4304` | 상시 운영 서버(`systemd --user` 듀얼 루프백 `4303` 호환 + `4304` 주 서버) 또는 단독 `npm run dev`(Vite `4303` → API `4304`). [상시 운영 분리 가이드](systemd-supervision.md) |
| `4323` / `4324` | `npm run dev:isolated` 격리 개발 모드(Vite `4323` → 순수 DEMO API `4324`). 상시 운영 `4303`/`4304`와 충돌 없이 KIS 키·운영 DB와 완전 분리 실행한다. |
| `4314..4316` (로컬 기본 `E2E_WORKERS=3` 3포트 블록, CI 기본 `E2E_WORKERS=1` 단일 `4314`; `E2E_PORT`·`E2E_WORKERS`로 변경 가능) | Playwright 워커별 독립 격리 서버. 빌드된 화면과 API를 함께 제공한다. |

## 워크트리와 실행 중인 서버 확인

Orca 사이드바에서 실행 대상 워크트리를 선택하고 터미널에서 `pwd`와 `git rev-parse --short HEAD`로 경로와 리비전을 확인한다. 아래 `orca`는 Orca IDE CLI를 뜻한다. Orca 터미널 밖에서는 설치된 IDE CLI(예: Linux의 `orca-ide`)를 사용한다.

`--worktree <worktree-selector>`에는 대상 워크트리의 선택자를 넣는다. 아래 `path:`는 메인 checkout 예시다. 경로로 구분할 수 없으면 `orca worktree list --json`에서 정확한 ID를 골라 사용한다. `id:a58b130b-e45c-432d-9d51-628c93a94bfc::/home/gon/llm-projects/gon-stock03`은 특정 시스템의 UUID 예시다.

```bash
orca worktree show --worktree path:/home/gon/llm-projects/gon-stock03
orca terminal list --worktree path:/home/gon/llm-projects/gon-stock03
orca ports --worktree path:/home/gon/llm-projects/gon-stock03
ss -H -ltnp '( sport = :4303 or sport = :4304 )'
```

`ss`는 Linux에서 같은 호스트의 리스너와 확인 가능한 PID를 보여 준다. 표시된 각각의 PID를 `ps -p PID -o pid,ppid,comm`과 `readlink /proc/PID/cwd`에 넣어 프로세스와 실제 checkout을 확인한다. 프로세스 환경이나 전체 명령행은 출력하지 않는다.

두 포트가 의도한 checkout의 같은 개발 실행에 속하고 필요한 버전과 설정을 사용하며 아래 상태 확인이 통과하면 기존 터미널과 주소를 재사용한다. 포트 하나만 있거나 경로·소유자가 다르거나 확인할 수 없으면 기동을 보류하고 실행 소유자에게 확인한다. 운영 중인 checkout에서 `npm ci`를 실행하거나 기존 프로세스를 임의로 종료하지 않는다.

## 개발 서버 기동과 확인

두 포트가 비어 있고 해당 checkout을 실행할 권한이 있을 때, Orca의 대상 터미널에서 의존성을 설치한다. 일반 개발에 쓰는 셸을 사용하고 전용 거래 승인·전략 계약·장전 자동화 설정을 가져오지 않는다.

```bash
node --version  # v24.x
npm ci
npm run dev
```

설치를 마친 뒤 Orca CLI로 새 실행 터미널을 만드는 방법도 있다. 아래 명령은 위의 `npm run dev`와 같은 서버를 기동하므로 한 곳에서만 실행한다. 워커가 만든 실행 터미널을 작업 종료 뒤에도 유지하려면 `--keep-open`을 붙인다.

```bash
orca terminal create --worktree path:/home/gon/llm-projects/gon-stock03 \
  --title dev-4303 --command 'npm run dev'
```

`npm run dev`는 웹과 API를 함께 시작한다. 기존 KIS 환경 설정을 사용하거나 [KIS 자동 주입 가이드](kis-auto-injection.md)에 따라 Infisical의 `dev /kis` 설정을 API에 전달한다. `npm run dev:realtime`은 기동 전에 모의 WebSocket 접속키를 요청하는 별도 경로이며 실제 구독은 별도다. 일반 개발·테스트 절차에서는 기본 명령을 사용한다. 자신이 시작한 개발 실행을 끝낼 때는 해당 터미널에서 `Ctrl+C`를 누른다.

기동 후 리스너를 다시 확인하고 API 응답과 Vite 프록시를 각각 점검한다. 아래 명령은 GET 응답 본문을 버리고 HTTP 코드만 출력한다. 헤더·상태 JSON·계좌 정보는 공유 로그에 남기지 않는다.

```bash
curl --noproxy '*' -fsS --max-time 5 -o /dev/null -w 'API %{http_code}\n' \
  http://127.0.0.1:4304/api/state
curl --noproxy '*' -fsS --max-time 5 -o /dev/null -w '웹 프록시 %{http_code}\n' \
  http://127.0.0.1:4303/api/state
```

두 응답이 `200`이면 로컬 API와 프록시 경로가 응답한 것이다. 연결 거부·시간 초과·비정상 상태가 나오면 각 포트의 리스너와 소유 터미널에서 초기 오류를 확인한다.

## Orca 내장 브라우저 열기

실행 대상 워크트리의 Orca 터미널에서 대시보드를 오른쪽 분할 창으로 연다. `--focus`는 선택 옵션이다. 창을 표시할 수 없는 호스트에서는 분할 대신 일반 탭으로 열릴 수 있다.

```bash
orca tab create --url http://127.0.0.1:4303/dashboard --split right
```

브라우저를 열면 화면에서 API 요청이 발생한다. 브라우저를 열기 전에 읽기 전용 상태만 확인하려면 위의 `curl`을 사용한다.

## 격리 워크트리에서 검사

검사 대상 checkout에서 Node 24와 `npm ci`로 의존성을 준비한다. 아래 예시는 Linux에서 필요한 `PATH`와 `HOME`만 전달해 기존 서버나 거래 실행에 사용하던 환경변수의 상속을 피한다. 로컬 기본값은 `E2E_WORKERS=3`이므로 E2E를 기본 포트로 실행하기 전에 `ss`로 3포트 블록(`4314..4316`) 전체가 비어 있는지 확인한다. 다른 워크트리와 포트를 분리해야 하면 `E2E_PORT`(`1024..65535`, 연속 블록 `E2E_PORT .. E2E_PORT + E2E_WORKERS - 1` 전체가 로컬 운영 포트 `4303`·`4304`와 겹치지 않는 값)를 지정한다. 또한 같은 호스트에서 병렬 워크트리·에이전트가 Playwright(Chromium)를 동시에 기동해 CPU·메모리 경합이나 포트 충돌을 일으키지 않도록 로컬 Playwright 실행은 반드시 머신 전역 잠금 `flock -o -w 1200 /tmp/orca-playwright-e2e.lock`으로 감싼다. 보조 fixture 서버는 OS 동적 포트(`listen(0)`)를 사용한다.

```bash
env -i PATH="$PATH" HOME="$HOME" npm test
env -i PATH="$PATH" HOME="$HOME" npm run build
env -i PATH="$PATH" HOME="$HOME" npx playwright install chromium
ss -H -ltnp '( sport >= :4314 and sport <= :4316 )'
flock -o -w 1200 /tmp/orca-playwright-e2e.lock \
  env -i PATH="$PATH" HOME="$HOME" npm run test:e2e
# 비기본 3포트 블록(4524..4526) 지정 예시(4303·4304 제외)
flock -o -w 1200 /tmp/orca-playwright-e2e.lock \
  env -i PATH="$PATH" HOME="$HOME" E2E_PORT=4524 E2E_WORKERS=3 npm run test:e2e
# 단일 워커(CI 조건) 실행 예시 — 반드시 E2E_WORKERS=1로 서버 포트 블록과 워커 수를 일치시킨다
flock -o -w 1200 /tmp/orca-playwright-e2e.lock \
  env -i PATH="$PATH" HOME="$HOME" E2E_PORT=4524 E2E_WORKERS=1 npm run test:e2e -- tests/browser/data-status.spec.ts
# scripts/e2e-server.ts 단독 실행 시(경계 포트 4301/4302/65534/65535 포함) E2E_WORKERS=1 고정 권장
env -i PATH="$PATH" HOME="$HOME" E2E_PORT=4524 E2E_WORKERS=1 node --import tsx scripts/e2e-server.ts
```

- `npm test`는 `tests/*.test.ts`를 실행한다. HTTP 테스트 헬퍼는 OS가 배정하는 임시 포트를 사용하고 테스트는 메모리 또는 임시 파일 DB를 사용한다. `npm run build`는 타입 검사 후 `dist/`를 생성한다. 두 명령에 `4314..4316` 격리 서버를 띄울 필요는 없다.
- `npm run test:e2e`는 `tests/browser`를 대상으로 한다. [Playwright 설정](../../playwright.config.ts)은 [E2E 포트 헬퍼](../../tests/browser/e2e-port.ts)로 `E2E_PORT`(미지정 시 기본 `4314`)와 `E2E_WORKERS`(로컬 기본 `3`, CI 기본 `1`, 허용 `1..8`)를 검증해 연속 포트 블록(`E2E_PORT .. E2E_PORT + E2E_WORKERS - 1`, `1024..65535` 중 `4303`·`4304` 제외)을 산출하고, 워커마다 독립된 [E2E 서버 스크립트](../../scripts/e2e-server.ts)를 기존 리스너 재사용 없이 기동한다. 각 자식 서버 `webServer.env`에는 `E2E_WORKERS='1'`과 `TEST_PARALLEL_INDEX=''`를 명시해 단일 포트만 담당하도록 고정하며, 스크립트는 `STOCK_DB=:memory:`를 지정하고 KIS 계약·승인·자격증명 환경변수를 격리한다. 별도 fixture 서버가 필요한 브라우저 테스트는 `listen(0)` 동적 포트와 `[E2E_PORT, 0]` 허용 Origin 자동 등록을 사용하므로 워커 간 서버 상태와 Origin이 서로 격리된다. 브라우저 검사 결과는 이 테스트 환경의 동작을 보여 준다.
- **Playwright CLI `--workers`(`-j`)와 `E2E_WORKERS` 주의**: 워커 수와 `webServer` 포트 블록 크기의 단일 기준은 `E2E_WORKERS` 환경변수다. Playwright CLI의 `--workers` / `-j` 옵션은 `playwright.config.ts` 평가(`E2E_SERVER_PORTS` 확정) 이후 적용되고 워커 프로세스 `argv`에는 전달되지 않는다. `--workers`를 `E2E_WORKERS`보다 크게 지정하면 초과 워커가 `TEST_PARALLEL_INDEX` 범위 검증(`RangeError`)으로 fail-closed 실패하고, `E2E_WORKERS` 없이 `--workers=1`만 지정하면 로컬 기본값(`3`)대로 불필요한 3개 포트 서버가 함께 기동된다. 병렬도를 바꾸려면 `E2E_WORKERS=1`처럼 환경변수를 기준으로 지정한다(`--workers`를 병기할 때는 `E2E_WORKERS`와 같은 값을 쓴다).
- **`scripts/e2e-server.ts` 단독 실행 주의**: 스크립트가 `tests/browser/e2e-port.ts`를 로드할 때 연속 포트 블록 검증을 수행하므로, `CI`가 없는 로컬 환경에서 단독 실행할 때 `E2E_WORKERS=1`을 생략하면 기본값 `3`이 적용되어 경계 포트(`4301`, `4302`, `65534`, `65535`)에서 `RangeError`가 발생할 수 있다. 단독 실행 시에는 `E2E_WORKERS=1`을 고정하고 `TEST_PARALLEL_INDEX`를 설정하지 않는다.
- **다중 워커 격리 탐침 범위와 원격 CI(`W=1`) 한계**: [워커 격리 탐침](../../tests/browser/e2e-worker-isolation.spec.ts)은 동적 워커 배정에 의존하지 않고 활성 구성된 모든 워커 슬롯(`0 .. E2E_WORKERS - 1`, `resolveWorkerPort(slot)`)에 대해 슬롯별 고유 마커 기록 → 이웃 슬롯 서버(`(slot + 1) % E2E_WORKERS` 포함 전체 이웃) 미노출 확인과 양방향 교차 `Origin` `GET /api/state`·`POST /api/journal` `403` 차단을 결정론적으로 대칭 검증한다. 단, 현재 원격 GitHub Actions CI는 `CI=true` 기본값(`E2E_WORKERS=1`, 2-shard × 1-worker)으로 동작해 이웃 워커 서버가 없으므로 다중 워커 탐침이 `test.skip(E2E_WORKERS < 2, ...)`로 건너뛰어진다. 다중 워커 서버 간 격리는 로컬 다중 워커 환경(`E2E_WORKERS>=2`, 기본 `3`)에서 검증하며, 원격 CI 다중 워커 확장은 이슈 `#316` 항목 4와 연계해 추적한다.
- 실패 시 첫 오류와 실패한 테스트 이름을 확인한다. 빌드 오류는 타입 검사·Vite 로그에서, 서버 기동 오류는 `dist/` 생성 여부와 사용 중인 포트 블록(`4314..4316` 또는 지정한 `E2E_PORT` 블록)에서, 브라우저 오류는 `playwright-report/`와 실패 시 남은 `test-results/` 트레이스에서 확인한다. 파일 단위 재실행도 `flock`과 같은 격리 환경에서 `E2E_WORKERS=1 npm run test:e2e -- tests/browser/data-status.spec.ts`처럼 경로를 지정한다.

별도의 [파일럿 리플레이](../../scripts/pilot/replay-entry.sh)도 자체 격리 환경에서 같은 서버 스크립트와 `4314`를 사용한다.

실행 스크립트와 운영 절차는 [package.json](../../package.json)과 [로컬 실행과 복구](local.md)를 참고한다.
