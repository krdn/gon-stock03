# syntax=docker/dockerfile:1
# GON Stock03 홈서버(192.168.0.5) 1단계 DEMO Fail-Closed 멀티스테이지 이미지
# - Node 24 내장 node:sqlite 단독 사용 (C++ node-gyp 애드온 0개 · Python ML 제외)
# - 비루트 UID/GID 1000:1000 실행 및 /api/readyz 자체 Node 헬스체크 내장

FROM node:24-bookworm-slim AS builder

WORKDIR /build

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json vite.config.ts playwright.config.ts index.html ./
COPY public ./public
COPY src ./src
COPY shared ./shared
COPY server ./server
COPY scripts ./scripts
COPY rsi ./rsi
COPY tests ./tests

RUN npm run build \
  && node --import tsx -e "Promise.all([import('./scripts/start-container.ts'),import('./scripts/live-paper-outbound-guard.ts'),import('./scripts/live-paper-worker-lockdown.ts'),import('./scripts/start-prod.ts'),import('./scripts/infisical-dev.ts'),import('./scripts/backup-sqlite.ts')]).then(()=>process.exit(0)).catch((e)=>{console.error(e);process.exit(1);})"

FROM node:24-bookworm-slim AS runtime

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates tzdata \
  && rm -rf /var/lib/apt/lists/* \
  && test "$(id -u node)" = "1000" \
  && test "$(id -g node)" = "1000"

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts \
  && npm cache clean --force \
  && node -e "import('tsx').then(()=>process.exit(0)).catch(()=>process.exit(1))" \
  && chown -R 1000:1000 /app

COPY --from=builder --chown=1000:1000 /build/dist ./dist
COPY --chown=1000:1000 server ./server
COPY --chown=1000:1000 shared ./shared
COPY --chown=1000:1000 scripts/start-container.ts scripts/live-paper-outbound-guard.ts scripts/live-paper-worker-lockdown.ts scripts/start-prod.ts scripts/infisical-dev.ts scripts/backup-sqlite.ts ./scripts/
COPY --chown=1000:1000 rsi/seeds ./rsi/seeds

# 읽기 전용 루트 파일시스템(--read-only)에서 바인드 마운트 타깃으로 사용할 고정 빈 디렉터리를 0700(1000:1000)으로 사전 생성
RUN install -d -m 0700 -o 1000 -g 1000 \
    /app/data \
    /app/data/ledger \
    /app/data/ai-alpha \
    /app/data/warehouse \
    /app/volumes \
    /app/volumes/backups \
    /app/volumes/state \
    /app/secrets \
  && rm -rf /home/node/.config/gon-stock03 /root/.config/gon-stock03

ENV NODE_ENV=production \
    TZ=Asia/Seoul \
    TMPDIR=/tmp \
    GON_STOCK_CONTAINER_MODE=demo \
    STOCK_CONTAINER_BIND=1 \
    HOST=0.0.0.0 \
    STOCK_PORT=4304 \
    STOCK_COMPAT_PORT=4303 \
    STOCK_DATA_DIR=/app/data/ledger \
    STOCK_BACKUP_DIR=/app/volumes/backups \
    XDG_STATE_HOME=/app/volumes/state \
    STOCK_ACCOUNT_LEASE_DIR=/app/volumes/state/account-leases \
    GON_AI_ALPHA_DIR=/app/data/ai-alpha \
    GON_ALPHA_WAREHOUSE_DB_PATH=/app/data/warehouse/alpha-warehouse.sqlite \
    STOCK_SHUTDOWN_TIMEOUT_MS=10000 \
    STOCK_FORCE_EXIT_TIMEOUT_MS=20000

EXPOSE 4303 4304

USER 1000:1000

RUN node --import tsx -e "Promise.all([import('./scripts/start-container.ts'),import('./scripts/live-paper-outbound-guard.ts'),import('./scripts/live-paper-worker-lockdown.ts'),import('./scripts/start-prod.ts'),import('./scripts/infisical-dev.ts'),import('./scripts/backup-sqlite.ts')]).then(()=>process.exit(0)).catch((e)=>{console.error(e);process.exit(1);})"

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "const p=process.env.STOCK_PORT||'4304';fetch('http://127.0.0.1:'+p+'/api/readyz',{headers:{Host:'127.0.0.1:'+p},signal:AbortSignal.timeout(4000)}).then(async r=>{if(r.status!==200)process.exit(1);const b=await r.json();process.exit(b&&b.ok===true&&b.status==='ready'?0:1);}).catch(()=>process.exit(1));"]

CMD ["node", "--import", "tsx", "scripts/start-container.ts"]
