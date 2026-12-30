/**
 * 단방향 P0 외부 웹훅 알림기 (`server/notifier.ts`).
 *
 * 안전 경계 및 설계 원칙:
 * - 오직 단방향 P0 발신 전용(양방향 원격 명령 수신·폴링·원격 조종 Anti-goal 금지).
 * - 프로덕션에서는 `https:` 스킴만 허용하며, `http:`·`file:`·제어문자·자격증명 포함 URL은 즉시 비활성화 + 시작 경고를 남긴다
 *   (단위 테스트에서만 명시적 `allowLoopbackHttpForTest: true` 또는 `fetchImpl` DI 허용).
 * - `fetch` 호출 시 `redirect: 'error'` 및 `AbortSignal.timeout(3000)`(기본 3초)을 강제한다.
 * - 호출부는 `await` 없는 동기 fire-and-forget(`notifyP0(...)`)만 호출하며,
 *   크기 제한 비동기 큐(기본 최대 64건, 초과 시 드롭 카운터 증가)와 모든 예외 내부 삼킴으로 주문·손절·대조 루프를 절대 블로킹하거나 중단시키지 않는다.
 * - 쿨다운은 `(eventType, entityKey)` 단위로 분리되며,
 *   `halted`, `reconcile_contradiction`, `foreign_order` 최초 발생은 쿨다운 억제에서 제외해 즉시 전송한다.
 */
import {
  isSensitiveFieldName,
  redactSensitive,
  redactSensitiveValue,
  summarizeMaskedWebhookTarget,
} from './redact.ts';

export {
  isSensitiveFieldName,
  redactSensitive,
  redactSensitiveValue,
  summarizeMaskedWebhookTarget,
};

export const P0_ALERT_EVENT_TYPES = [
  'halted',
  'autopilot_halt_prolonged',
  'reconcile_contradiction',
  'foreign_order',
  'circuit_breaker',
  'feed_degraded',
  'protective_resume_status',
  'backup_failed',
] as const;

export type P0AlertEventType = (typeof P0_ALERT_EVENT_TYPES)[number];

export type P0AlertWebhookFormat = 'auto' | 'slack' | 'discord' | 'json';

/** 최초 발생 시 어떠한 쿨다운 억제에서도 무조건 제외해 즉시 발송하는 3대 핵심 P0 이벤트. */
export const FIRST_OCCURRENCE_UNSUPPRESSED_EVENTS: ReadonlySet<P0AlertEventType> = new Set([
  'halted',
  'reconcile_contradiction',
  'foreign_order',
]);

export const DEFAULT_ALERT_COOLDOWN_MS = 60_000;
export const DEFAULT_ALERT_TIMEOUT_MS = 3_000;
export const DEFAULT_ALERT_MAX_QUEUE_SIZE = 64;
export const DEFAULT_MAX_TRACKED_COOLDOWN_KEYS = 512;

export interface P0AlertInput {
  eventType: P0AlertEventType;
  /** `(event_type, entity_key)` 쿨다운 격리 키 (미지정 시 `'global'`). */
  entityKey?: string;
  title: string;
  detail: string;
  severity?: 'critical' | 'warning' | 'info';
  occurredAt?: string;
  metadata?: Record<string, string | number | boolean | null>;
}

export interface P0AlertStatusSummary {
  enabled: boolean;
  configured: boolean;
  format: P0AlertWebhookFormat;
  maskedTarget: string | null;
  configWarning: string | null;
  cooldownMs: number;
  queueDepth: number;
  maxQueueSize: number;
  sentCount: number;
  failedCount: number;
  droppedCount: number;
  suppressedCount: number;
  lastEventAt: string | null;
  lastSentAt: string | null;
  lastErrorAt: string | null;
}

export interface P0AlertNotifierOptions {
  webhookUrl?: string;
  format?: string;
  cooldownMs?: number;
  timeoutMs?: number;
  maxQueueSize?: number;
  maxTrackedCooldownKeys?: number;
  fetchImpl?: typeof fetch;
  /** 단위 테스트 전용: `127.0.0.1` / `localhost` 루프백 모의 HTTP 서버 전송 허용 여부(기본 `false`). */
  allowLoopbackHttpForTest?: boolean;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  extraSecretsProvider?: () => readonly (string | undefined | null)[];
  onWarn?: (warning: string) => void;
}

export type P0NotifyResult =
  | { queued: true }
  | { queued: false; reason: 'disabled' | 'cooldown' | 'queue_full' | 'closed' | 'internal_error' };

interface QueuedAlertItem {
  eventType: P0AlertEventType;
  entityKey: string;
  severity: 'critical' | 'warning' | 'info';
  title: string;
  detail: string;
  occurredAt: string;
  metadata?: Record<string, string | number | boolean | null>;
}

function parseWebhookFormat(raw: string | undefined): P0AlertWebhookFormat {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (normalized === 'slack' || normalized === 'discord' || normalized === 'json') {
    return normalized;
  }
  return 'auto';
}

function parseCooldownMs(raw: number | string | undefined): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.min(86_400_000, Math.floor(raw));
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const num = Number(raw.trim());
    if (Number.isFinite(num) && num >= 0) {
      return Math.min(86_400_000, Math.floor(num));
    }
  }
  return DEFAULT_ALERT_COOLDOWN_MS;
}

function validateWebhookUrl(
  rawUrl: string | undefined,
  allowLoopbackHttpForTest: boolean,
): {
  configured: boolean;
  enabled: boolean;
  validatedUrl: string | null;
  parsedOrigin: string | null;
  parsedHostname: string | null;
  parsedPathname: string | null;
  maskedTarget: string | null;
  warning: string | null;
} {
  if (rawUrl === undefined) {
    return {
      configured: false,
      enabled: false,
      validatedUrl: null,
      parsedOrigin: null,
      parsedHostname: null,
      parsedPathname: null,
      maskedTarget: null,
      warning: null,
    };
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 && rawUrl.length === 0) {
    return {
      configured: false,
      enabled: false,
      validatedUrl: null,
      parsedOrigin: null,
      parsedHostname: null,
      parsedPathname: null,
      maskedTarget: null,
      warning: null,
    };
  }
  if (trimmed.length === 0 || /[\x00-\x1f\x7f\s]/.test(rawUrl.trim()) || /[\x00-\x1f\x7f]/.test(rawUrl)) {
    return {
      configured: true,
      enabled: false,
      validatedUrl: null,
      parsedOrigin: null,
      parsedHostname: null,
      parsedPathname: null,
      maskedTarget: null,
      warning: '알림 웹훅 URL에 제어문자 또는 공백이 포함되어 외부 알림을 비활성화했습니다.',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      configured: true,
      enabled: false,
      validatedUrl: null,
      parsedOrigin: null,
      parsedHostname: null,
      parsedPathname: null,
      maskedTarget: null,
      warning: '알림 웹훅 URL 형식이 올바르지 않아 외부 알림을 비활성화했습니다.',
    };
  }

  if (parsed.username || parsed.password) {
    return {
      configured: true,
      enabled: false,
      validatedUrl: null,
      parsedOrigin: null,
      parsedHostname: null,
      parsedPathname: null,
      maskedTarget: null,
      warning: '알림 웹훅 URL에 사용자 자격증명을 포함할 수 없어 외부 알림을 비활성화했습니다.',
    };
  }

  const isLoopbackHttpAllowed =
    allowLoopbackHttpForTest &&
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
    parsed.port !== '';

  if (parsed.protocol !== 'https:' && !isLoopbackHttpAllowed) {
    return {
      configured: true,
      enabled: false,
      validatedUrl: null,
      parsedOrigin: null,
      parsedHostname: null,
      parsedPathname: null,
      maskedTarget: null,
      warning: `보안 정책상 https: 스킴 웹훅만 허용됩니다(수신 스킴: ${parsed.protocol}) · 외부 알림을 비활성화했습니다.`,
    };
  }

  return {
    configured: true,
    enabled: true,
    validatedUrl: parsed.toString(),
    parsedOrigin: parsed.origin,
    parsedHostname: parsed.hostname.toLowerCase(),
    parsedPathname: parsed.pathname,
    maskedTarget: `${parsed.origin}/[REDACTED]`,
    warning: null,
  };
}

export class P0AlertNotifier {
  private readonly validatedUrl: string | null;
  private readonly rawConfiguredSecret: string | undefined;
  private readonly enabled: boolean;
  private readonly configured: boolean;
  private readonly format: P0AlertWebhookFormat;
  private readonly effectiveKind: 'slack' | 'discord' | 'json';
  private readonly maskedTarget: string | null;
  private readonly configWarning: string | null;
  private readonly cooldownMs: number;
  private readonly timeoutMs: number;
  private readonly maxQueueSize: number;
  private readonly maxTrackedCooldownKeys: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly extraSecretsProvider?: () => readonly (string | undefined | null)[];

  private readonly queue: QueuedAlertItem[] = [];
  private readonly cooldownUntilByKey = new Map<string, number>();
  private pumping = false;
  private closed = false;
  private idleWaiters: Array<() => void> = [];

  private sentCount = 0;
  private failedCount = 0;
  private droppedCount = 0;
  private suppressedCount = 0;
  private lastEventAt: string | null = null;
  private lastSentAt: string | null = null;
  private lastErrorAt: string | null = null;

  constructor(options: P0AlertNotifierOptions = {}) {
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.extraSecretsProvider = options.extraSecretsProvider;

    const rawUrl =
      options.webhookUrl !== undefined
        ? options.webhookUrl
        : this.env.GON_STOCK_ALERT_WEBHOOK_URL;
    this.rawConfiguredSecret = typeof rawUrl === 'string' && rawUrl.trim().length >= 3 ? rawUrl.trim() : undefined;

    this.format = parseWebhookFormat(
      options.format !== undefined ? options.format : this.env.GON_STOCK_ALERT_WEBHOOK_FORMAT,
    );
    this.cooldownMs = parseCooldownMs(
      options.cooldownMs !== undefined ? options.cooldownMs : this.env.GON_STOCK_ALERT_COOLDOWN_MS,
    );
    this.timeoutMs =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.min(30_000, Math.floor(options.timeoutMs))
        : DEFAULT_ALERT_TIMEOUT_MS;
    this.maxQueueSize =
      typeof options.maxQueueSize === 'number' && Number.isFinite(options.maxQueueSize) && options.maxQueueSize >= 1
        ? Math.min(1_024, Math.floor(options.maxQueueSize))
        : DEFAULT_ALERT_MAX_QUEUE_SIZE;
    this.maxTrackedCooldownKeys =
      typeof options.maxTrackedCooldownKeys === 'number' &&
      Number.isFinite(options.maxTrackedCooldownKeys) &&
      options.maxTrackedCooldownKeys >= 1
        ? Math.min(16_384, Math.floor(options.maxTrackedCooldownKeys))
        : DEFAULT_MAX_TRACKED_COOLDOWN_KEYS;

    const validation = validateWebhookUrl(rawUrl, options.allowLoopbackHttpForTest === true);
    this.configured = validation.configured;
    this.enabled = validation.enabled;
    this.validatedUrl = validation.validatedUrl;
    this.maskedTarget = validation.maskedTarget;
    this.configWarning = validation.warning ? this.sanitize(validation.warning) : null;

    if (this.format === 'slack') {
      this.effectiveKind = 'slack';
    } else if (this.format === 'discord') {
      this.effectiveKind = 'discord';
    } else if (this.format === 'json') {
      this.effectiveKind = 'json';
    } else if (validation.parsedHostname === 'hooks.slack.com') {
      this.effectiveKind = 'slack';
    } else if (
      (validation.parsedHostname === 'discord.com' ||
        validation.parsedHostname === 'discordapp.com' ||
        validation.parsedHostname === 'ptb.discord.com' ||
        validation.parsedHostname === 'canary.discord.com') &&
      validation.parsedPathname?.startsWith('/api/webhooks/')
    ) {
      this.effectiveKind = 'discord';
    } else {
      this.effectiveKind = 'json';
    }

    if (this.configWarning) {
      const warnFn = options.onWarn ?? ((msg: string) => console.warn(msg));
      try {
        warnFn(`[P0AlertNotifier] ${this.configWarning}`);
      } catch {
        // 경고 콜백 예외 격리
      }
    }
  }

  static fromEnvironment(options: Omit<P0AlertNotifierOptions, 'env'> = {}): P0AlertNotifier {
    return new P0AlertNotifier({ ...options, env: process.env });
  }

  private sanitize(raw: string): string {
    let extra: readonly (string | undefined | null)[] = [];
    try {
      extra = this.extraSecretsProvider ? this.extraSecretsProvider() : [];
    } catch {
      extra = [];
    }
    return redactSensitive(raw, [this.rawConfiguredSecret, ...extra], this.env);
  }

  private sanitizeEntityKey(raw: string | undefined): string {
    const base = (raw ?? 'global').trim() || 'global';
    return this.sanitize(base).replace(/[\x00-\x1f\x7f\s]+/g, '_').slice(0, 160) || 'global';
  }

  private pruneCooldownEntries(nowMs: number): void {
    for (const [key, untilMs] of this.cooldownUntilByKey) {
      if (untilMs <= nowMs) {
        this.cooldownUntilByKey.delete(key);
      }
    }
    if (this.cooldownUntilByKey.size <= this.maxTrackedCooldownKeys) {
      return;
    }
    // 상한 초과 시 만료 시각이 가장 빠른 엔트리부터 제거하여 장기 실행 메모리 누적을 원천 차단한다(m2).
    const sortedByExpiry = [...this.cooldownUntilByKey.entries()].sort((a, b) => a[1] - b[1]);
    const excess = this.cooldownUntilByKey.size - this.maxTrackedCooldownKeys;
    for (let i = 0; i < excess; i++) {
      const victim = sortedByExpiry[i];
      if (victim) {
        this.cooldownUntilByKey.delete(victim[0]);
      }
    }
  }

  /** 현재 메모리에 유지 중인 활성 쿨다운 엔트리 개수를 반환한다(장기 실행 메모리 바운드 검증용). */
  trackedCooldownKeyCount(): number {
    this.pruneCooldownEntries(this.now());
    return this.cooldownUntilByKey.size;
  }

  /**
   * 단방향 P0 알림을 비블로킹 fire-and-forget으로 큐에 적재한다.
   * 어떠한 예외도 호출부로 전파하지 않는다.
   */
  notifyP0(input: P0AlertInput): P0NotifyResult {
    try {
      if (this.closed) {
        return { queued: false, reason: 'closed' };
      }
      const nowMs = this.now();
      const nowIso = new Date(nowMs).toISOString();
      this.lastEventAt = nowIso;

      this.pruneCooldownEntries(nowMs);

      if (!this.enabled || !this.validatedUrl) {
        return { queued: false, reason: 'disabled' };
      }

      const entityKey = this.sanitizeEntityKey(input.entityKey);
      const cooldownKey = `${input.eventType}:${entityKey}`;
      const existingUntil = this.cooldownUntilByKey.get(cooldownKey);
      const bypassCooldownOnFirst =
        existingUntil === undefined && FIRST_OCCURRENCE_UNSUPPRESSED_EVENTS.has(input.eventType);

      if (!bypassCooldownOnFirst && existingUntil !== undefined && nowMs < existingUntil) {
        this.suppressedCount += 1;
        return { queued: false, reason: 'cooldown' };
      }

      if (this.queue.length >= this.maxQueueSize) {
        this.droppedCount += 1;
        return { queued: false, reason: 'queue_full' };
      }

      if (this.cooldownMs > 0) {
        this.cooldownUntilByKey.set(cooldownKey, nowMs + this.cooldownMs);
        this.pruneCooldownEntries(nowMs);
      }

      let extraSecrets: readonly (string | undefined | null)[] = [];
      try {
        extraSecrets = this.extraSecretsProvider ? this.extraSecretsProvider() : [];
      } catch {
        extraSecrets = [];
      }
      const redactedMetaObj = input.metadata
        ? redactSensitiveValue(
            input.metadata,
            [this.rawConfiguredSecret, ...extraSecrets],
            this.env,
          )
        : undefined;
      const sanitizedMetadata: Record<string, string | number | boolean | null> | undefined =
        redactedMetaObj
          ? Object.fromEntries(
              Object.entries(redactedMetaObj).map(([k, v]) => [
                this.sanitize(k).slice(0, 64),
                isSensitiveFieldName(k)
                  ? '[REDACTED]'
                  : typeof v === 'string'
                    ? this.sanitize(v).slice(0, 300)
                    : v,
              ]),
            )
          : undefined;

      this.queue.push({
        eventType: input.eventType,
        entityKey,
        severity: input.severity ?? 'critical',
        title: this.sanitize(input.title).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 200),
        detail: this.sanitize(input.detail).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 1_000),
        occurredAt: input.occurredAt ? this.sanitize(input.occurredAt).slice(0, 64) : nowIso,
        ...(sanitizedMetadata ? { metadata: sanitizedMetadata } : {}),
      });

      this.schedulePump();
      return { queued: true };
    } catch {
      return { queued: false, reason: 'internal_error' };
    }
  }

  private buildRequestBody(item: QueuedAlertItem): string {
    const textSummary = `[GON-STOCK03 P0 · ${item.eventType}] ${item.title}\n대상: ${item.entityKey} | 시각: ${item.occurredAt}\n${item.detail}`;
    const safeSummary = this.sanitize(textSummary);

    if (this.effectiveKind === 'slack') {
      return JSON.stringify({ text: safeSummary });
    }
    if (this.effectiveKind === 'discord') {
      return JSON.stringify({ content: safeSummary.slice(0, 1_950) });
    }
    return this.sanitize(
      JSON.stringify({
        source: 'gon-stock03',
        direction: 'one_way_p0_alert',
        eventType: item.eventType,
        entityKey: item.entityKey,
        severity: item.severity,
        title: item.title,
        detail: item.detail,
        occurredAt: item.occurredAt,
        ...(item.metadata ? { metadata: item.metadata } : {}),
      }),
    );
  }

  private schedulePump(): void {
    if (this.pumping) return;
    this.pumping = true;
    void this.pumpLoop()
      .catch(() => {
        // 모든 비동기 전송 예외 내부 격리
      })
      .finally(() => {
        this.pumping = false;
        if (this.queue.length > 0 && !this.closed) {
          this.schedulePump();
          return;
        }
        const waiters = this.idleWaiters.splice(0);
        for (const notify of waiters) {
          try {
            notify();
          } catch {
            // ignore waiter error
          }
        }
      });
  }

  private async pumpLoop(): Promise<void> {
    while (this.queue.length > 0) {
      const item = this.queue.shift();
      if (!item || !this.validatedUrl) continue;
      try {
        const body = this.buildRequestBody(item);
        const res = await this.fetchImpl(this.validatedUrl, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(this.timeoutMs),
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'User-Agent': 'gon-stock03-p0-notifier/1.0',
          },
          body,
        });
        // 응답 본문을 메모리에 적재하지 않고 스트림을 즉시 취소해 리소스·메모리 누수를 방지한다(m2).
        try {
          await res.body?.cancel();
        } catch {
          // ignore body cancel error
        }
        if (res.ok) {
          this.sentCount += 1;
          this.lastSentAt = new Date(this.now()).toISOString();
        } else {
          this.failedCount += 1;
          this.lastErrorAt = new Date(this.now()).toISOString();
        }
      } catch {
        this.failedCount += 1;
        this.lastErrorAt = new Date(this.now()).toISOString();
      }
    }
  }

  /**
   * 종료(graceful shutdown) 또는 테스트 검증 시 현재 큐에 남은 알림이 비워질 때까지 짧은 타임아웃 내에서 대기한다.
   */
  async flush(maxWaitMs = 2_000): Promise<void> {
    if (!this.pumping && this.queue.length === 0) return;
    const waitIdle = new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(10, Math.floor(maxWaitMs)));
      timer.unref?.();
    });
    try {
      await Promise.race([waitIdle, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  hasPendingWork(): boolean {
    return this.pumping || this.queue.length > 0;
  }

  /**
   * 종료 시 추가 적재를 막고 잔여 큐를 짧은 타임아웃 내 flush한다.
   * 모든 진행 중 전송이 타임아웃 내 정상 완료되면 `true`, 미완료 잔량이 남았으면 `false`를 반환한다.
   */
  async close(flushTimeoutMs = 2_000): Promise<boolean> {
    this.closed = true;
    await this.flush(flushTimeoutMs);
    const cleanlyDrained = !this.pumping && this.queue.length === 0;
    this.queue.length = 0;
    return cleanlyDrained;
  }

  /**
   * `/api/state` 노출용 안전 관측 요약을 반환한다(웹훅 URL 원문은 절대 포함하지 않음).
   */
  snapshot(): P0AlertStatusSummary {
    return {
      enabled: this.enabled,
      configured: this.configured,
      format: this.format,
      maskedTarget: this.maskedTarget,
      configWarning: this.configWarning,
      cooldownMs: this.cooldownMs,
      queueDepth: this.queue.length,
      maxQueueSize: this.maxQueueSize,
      sentCount: this.sentCount,
      failedCount: this.failedCount,
      droppedCount: this.droppedCount,
      suppressedCount: this.suppressedCount,
      lastEventAt: this.lastEventAt,
      lastSentAt: this.lastSentAt,
      lastErrorAt: this.lastErrorAt,
    };
  }
}
