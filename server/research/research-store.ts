/**
 * 전략 연구 전용 SQLite 영속 저장소(`server/research/research-store.ts`).
 * - 운영 `workspace.sqlite`와 물리적으로 분리된 `.local/research.sqlite`만 사용한다.
 * - 부팅 시 DB 오픈 전에 `assertIsolatedResearchDbPath` 물리 격리 가드를 선실행하여
 *   동일 경로·심볼릭 링크·부모 디렉터리 심볼릭 링크·하드링크(동일 dev/ino) 충돌을
 *   즉시 `FORBIDDEN_SHARED_WORKSPACE_DB` 예외로 차단한다.
 * - `PromotionStage` SQL CHECK 제약에 실거래 단계 리터럴을 원천 배제한다.
 */
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { computeGenomeId, validateStrategyGenome } from '../../shared/quant/genome.ts';
import type {
  AblationReport,
  CpcvDiagnosticReport,
  DatasetKind,
  EvaluationResult,
  GuardrailEvidence,
  MetricVector6,
  PromotionRejectionCode,
  PromotionStage,
  StrategyFamily,
  StrategyGenomeV1,
  WalkForwardReport,
} from '../../shared/quant/types.ts';
import {
  ALLOWED_PROMOTION_STAGES,
  BUDGET_PRESET_ITERATIONS,
  ResearchHttpError,
  type ArenaEventEntry,
  type ArenaSessionState,
  type ArenaSpeedMode,
  type ArenaStandingEntry,
  type CompatibleContractDto,
  type ResearchArenaSessionRecord,
  type ResearchBudgetPreset,
  type ResearchCandidateRecord,
  type ResearchDatasetId,
  type ResearchGenomeRecord,
  type ResearchRunCheckpoint,
  type ResearchRunEventRecord,
  type ResearchRunMode,
  type ResearchRunProgress,
  type ResearchRunRecord,
  type ResearchRunState,
  type ResearchRunSummary,
  type ResearchTrialEvidenceSnapshot,
  type ResearchTrialRecord,
  type ResearchTrialStatus,
  type StressMatrixSummary,
} from './types.ts';

/** 기본 무제한 기준선 시드 ID (`rsi/seeds/seed-unconstrained-baseline.json`). */
export const DEFAULT_BASELINE_GENOME_ID =
  '6b9a193c8d0cf9eb7593169a7c1cfc260552f77062dbfd17cf1fbcd075a512dc';

/** 신규 queued 라운드가 lease 획득 전 오판 회수되지 않도록 보호하는 기본 유예 기간(ms). */
export const QUEUED_ORPHAN_GRACE_MS = 30_000;

const MAX_SYMLINK_HOPS = 40;
const SQLITE_SIDECAR_SUFFIXES = ['', '-wal', '-shm', '-journal'] as const;

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SEEDS_DIR = path.resolve(MODULE_DIR, '..', '..', 'rsi', 'seeds');

/**
 * 존재하지 않는 하위 경로 및 깨진 심볼릭 링크를 포함해 경로의 물리적 타깃을 재귀 해석한다.
 */
function resolvePhysicalPathWithSymlinks(rawPath: string): string {
  const abs = path.resolve(rawPath);
  const parsedRoot = path.parse(abs).root;
  const queue = abs.slice(parsedRoot.length).split(path.sep).filter(Boolean);

  let current = parsedRoot;
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      current = path.dirname(current);
      continue;
    }

    const next = path.join(current, seg);
    const lst = lstatSync(next, { throwIfNoEntry: false });
    if (!lst) {
      current = next;
      continue;
    }

    if (lst.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        throw new ResearchHttpError(
          500,
          'FORBIDDEN_SHARED_WORKSPACE_DB',
          `FORBIDDEN_SHARED_WORKSPACE_DB: 심볼릭 링크 순환이 감지되었습니다(${next}).`,
        );
      }
      const target = readlinkSync(next);
      const resolvedTarget = path.isAbsolute(target) ? target : path.resolve(current, target);
      const targetRoot = path.parse(resolvedTarget).root;
      const targetSegs = resolvedTarget.slice(targetRoot.length).split(path.sep).filter(Boolean);
      current = targetRoot;
      queue.unshift(...targetSegs);
      continue;
    }

    current = next;
  }

  return current;
}

/**
 * 가장 깊은 실존 조상 디렉터리의 `realpathSync`와 나머지 세그먼트를 결합해 정규화 경로를 산출한다.
 */
function resolveViaExistingAncestorRealpath(absPath: string): string {
  const trailing: string[] = [];
  let cursor = absPath;

  while (true) {
    if (existsSync(cursor)) {
      const realBase = realpathSync(cursor);
      return trailing.length > 0 ? path.join(realBase, ...trailing.reverse()) : realBase;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return absPath;
    }
    trailing.push(path.basename(cursor));
    cursor = parent;
  }
}

interface ConstituentFileIdentity {
  rawPath: string;
  canonicalPaths: Set<string>;
  inodes: Array<{ dev: number | bigint; ino: number | bigint }>;
}

function inspectConstituentFileIdentity(filePath: string): ConstituentFileIdentity {
  const absPath = path.resolve(filePath);
  const canonicalPaths = new Set<string>([absPath]);
  const inodes: Array<{ dev: number | bigint; ino: number | bigint }> = [];

  const lst = lstatSync(absPath, { throwIfNoEntry: false });
  if (lst?.isSymbolicLink()) {
    const rawTarget = readlinkSync(absPath);
    const directTarget = path.resolve(path.dirname(absPath), rawTarget);
    canonicalPaths.add(directTarget);
    canonicalPaths.add(resolveViaExistingAncestorRealpath(directTarget));
  } else if (lst) {
    inodes.push({ dev: lst.dev, ino: lst.ino });
  }

  const physPath = resolvePhysicalPathWithSymlinks(absPath);
  canonicalPaths.add(physPath);
  canonicalPaths.add(resolveViaExistingAncestorRealpath(physPath));
  canonicalPaths.add(resolveViaExistingAncestorRealpath(absPath));

  try {
    if (existsSync(absPath)) {
      const real = realpathSync(absPath);
      canonicalPaths.add(real);
      const st = statSync(absPath);
      inodes.push({ dev: st.dev, ino: st.ino });
    }
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
    if (code === 'ELOOP') {
      throw new ResearchHttpError(
        500,
        'FORBIDDEN_SHARED_WORKSPACE_DB',
        `FORBIDDEN_SHARED_WORKSPACE_DB: 심볼릭 링크 루프가 감지되었습니다(${absPath}).`,
      );
    }
  }

  return { rawPath: absPath, canonicalPaths, inodes };
}

function collectBaseAndSidecarPaths(baseAbsPath: string): string[] {
  const bases = new Set<string>([
    baseAbsPath,
    resolvePhysicalPathWithSymlinks(baseAbsPath),
    resolveViaExistingAncestorRealpath(baseAbsPath),
  ]);
  if (existsSync(baseAbsPath)) {
    try {
      bases.add(realpathSync(baseAbsPath));
    } catch {
      // 깨진 링크는 물리 해석 경로로 이미 포함됨
    }
  }
  const expanded = new Set<string>();
  for (const b of bases) {
    for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
      expanded.add(`${b}${suffix}`);
    }
  }
  return [...expanded];
}

/**
 * `researchDbPath`와 운영 `workspaceDbPath`의 본체 및 모든 SQLite 사이드카(`-wal`, `-shm`, `-journal`)
 * 전체 쌍에 대해 경로 정규화(`lstatSync`/`readlinkSync`/`realpathSync`/조상 `realpathSync`) 및
 * 실존 파일 물리 식별자(`dev`, `ino`) 교차 대조를 수행한다.
 * 어느 한 쌍이라도 충돌하거나 별칭(하드링크·심링크)이면 DB 오픈 전 즉시 `FORBIDDEN_SHARED_WORKSPACE_DB`를 던진다.
 */
export function assertIsolatedResearchDbPath(
  researchDbPath: string,
  workspaceDbPath: string,
  options: { allowDistinctInMemory?: boolean } = {},
): void {
  if (typeof researchDbPath !== 'string' || researchDbPath.trim().length === 0) {
    throw new ResearchHttpError(
      500,
      'FORBIDDEN_SHARED_WORKSPACE_DB',
      'FORBIDDEN_SHARED_WORKSPACE_DB: 유효한 researchDbPath가 필요합니다.',
    );
  }
  if (typeof workspaceDbPath !== 'string' || workspaceDbPath.trim().length === 0) {
    throw new ResearchHttpError(
      500,
      'FORBIDDEN_SHARED_WORKSPACE_DB',
      'FORBIDDEN_SHARED_WORKSPACE_DB: 유효한 workspaceDbPath가 필요합니다.',
    );
  }

  const trimR = researchDbPath.trim();
  const trimW = workspaceDbPath.trim();

  if (trimR === ':memory:' || trimW === ':memory:') {
    if (trimR === trimW && !options.allowDistinctInMemory) {
      throw new ResearchHttpError(
        500,
        'FORBIDDEN_SHARED_WORKSPACE_DB',
        'FORBIDDEN_SHARED_WORKSPACE_DB: researchDbPath와 workspaceDbPath가 동일한 메모리 경로를 공유할 수 없습니다.',
      );
    }
    return;
  }

  const absR = path.resolve(trimR);
  const absW = path.resolve(trimW);

  const rDescriptors = collectBaseAndSidecarPaths(absR).map((p) =>
    inspectConstituentFileIdentity(p),
  );
  const wDescriptors = collectBaseAndSidecarPaths(absW).map((p) =>
    inspectConstituentFileIdentity(p),
  );

  for (const dR of rDescriptors) {
    for (const dW of wDescriptors) {
      for (const pR of dR.canonicalPaths) {
        if (dW.canonicalPaths.has(pR)) {
          throw new ResearchHttpError(
            500,
            'FORBIDDEN_SHARED_WORKSPACE_DB',
            `FORBIDDEN_SHARED_WORKSPACE_DB: 연구 DB 또는 사이드카(${dR.rawPath})가 운영 workspace DB 또는 사이드카(${dW.rawPath})와 충돌합니다.`,
          );
        }
      }

      for (const idR of dR.inodes) {
        for (const idW of dW.inodes) {
          if (idR.dev === idW.dev && idR.ino === idW.ino) {
            throw new ResearchHttpError(
              500,
              'FORBIDDEN_SHARED_WORKSPACE_DB',
              `FORBIDDEN_SHARED_WORKSPACE_DB: 연구 DB 구성 파일(${dR.rawPath})과 운영 workspace DB 구성 파일(${dW.rawPath})이 동일한 물리 inode(dev/ino)를 공유합니다.`,
            );
          }
        }
      }
    }
  }
}

export interface ResearchStoreOptions {
  researchDbPath: string;
  workspaceDbPath: string;
  seedsDir?: string;
  maxConcurrentRuns?: number;
  allowDistinctInMemory?: boolean;
  leaseOwner?: string;
  queuedOrphanGraceMs?: number;
  now?: () => number;
}

export interface CreateRunRequest {
  idempotencyKey: string | null;
  requestHash: string;
  datasetId: ResearchDatasetId;
  datasetKind: DatasetKind;
  datasetSha: string | null;
  seed: string;
  mode: ResearchRunMode;
  budgetPreset: ResearchBudgetPreset;
  parentGenomeId: string;
  lineageId: string;
  config: Record<string, unknown>;
}

function parseJsonOrNull<T>(raw: unknown): T | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  return JSON.parse(raw) as T;
}

/**
 * 연구 전용 SQLite 원장(`ResearchStore`).
 */
export class ResearchStore {
  readonly researchDbPath: string;
  readonly workspaceDbPath: string;
  readonly instanceId: string;
  readonly maxConcurrentRuns: number;
  readonly queuedOrphanGraceMs: number;
  private readonly nowFn: () => number;
  private readonly db: DatabaseSync;
  private inTx = false;
  private closed = false;

  constructor(options: ResearchStoreOptions) {
    assertIsolatedResearchDbPath(options.researchDbPath, options.workspaceDbPath, {
      allowDistinctInMemory: options.allowDistinctInMemory,
    });

    this.researchDbPath =
      options.researchDbPath.trim() === ':memory:'
        ? ':memory:'
        : path.resolve(options.researchDbPath.trim());
    this.workspaceDbPath =
      options.workspaceDbPath.trim() === ':memory:'
        ? ':memory:'
        : path.resolve(options.workspaceDbPath.trim());
    this.instanceId =
      options.leaseOwner && options.leaseOwner.trim().length > 0
        ? options.leaseOwner.trim()
        : `research-store-${randomUUID()}`;
    this.maxConcurrentRuns = Math.max(1, Math.floor(options.maxConcurrentRuns ?? 2));
    this.queuedOrphanGraceMs = Math.max(
      0,
      Math.floor(options.queuedOrphanGraceMs ?? QUEUED_ORPHAN_GRACE_MS),
    );
    this.nowFn = options.now ?? (() => Date.now());

    if (this.researchDbPath !== ':memory:') {
      mkdirSync(path.dirname(this.researchDbPath), { recursive: true, mode: 0o700 });
      // 디렉터리 생성 후 한 번 더 물리 격리 재확인
      assertIsolatedResearchDbPath(this.researchDbPath, this.workspaceDbPath);
    }

    this.db = new DatabaseSync(this.researchDbPath);
    try {
      this.initSchema();
      this.loadFrozenSeedsIdempotent(options.seedsDir ?? DEFAULT_SEEDS_DIR);
      this.recoverInterruptedRunsOnBoot();
    } catch (err) {
      this.db.close();
      this.closed = true;
      throw err;
    }
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS research_runs (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT UNIQUE,
        request_hash TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('queued','running','paused','completed','cancelled','failed')),
        revision INTEGER NOT NULL DEFAULT 1,
        lease_owner TEXT,
        lease_expires_at TEXT,
        fencing_token INTEGER NOT NULL DEFAULT 0,
        dataset_id TEXT NOT NULL,
        dataset_kind TEXT NOT NULL,
        dataset_sha TEXT,
        seed TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('evolution','guardrail_induction','ablation')),
        budget_preset TEXT NOT NULL CHECK(budget_preset IN ('quick','standard','deep')),
        parent_genome_id TEXT,
        config_json TEXT NOT NULL,
        progress_json TEXT NOT NULL,
        checkpoint_json TEXT,
        summary_json TEXT,
        error_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_research_runs_state ON research_runs(state, created_at DESC);

      CREATE TABLE IF NOT EXISTS research_run_events (
        run_id TEXT NOT NULL REFERENCES research_runs(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(run_id, seq)
      );

      CREATE INDEX IF NOT EXISTS idx_research_run_events_lookup ON research_run_events(run_id, seq ASC);

      CREATE TABLE IF NOT EXISTS research_trials (
        trial_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES research_runs(id) ON DELETE CASCADE,
        trial_key TEXT,
        lineage_id TEXT NOT NULL,
        genome_id TEXT NOT NULL,
        parent_genome_id TEXT,
        family TEXT NOT NULL,
        unconstrained INTEGER NOT NULL CHECK(unconstrained IN (0, 1)),
        status TEXT NOT NULL CHECK(status IN ('registered','scored','failed','cancelled')),
        train_score REAL,
        holdout_score REAL,
        metric_vector_json TEXT,
        hard_gates_passed INTEGER,
        gate_failures_json TEXT,
        genome_json TEXT,
        trial_evidence_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_research_trials_run ON research_trials(run_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS research_genomes (
        genome_id PRIMARY KEY,
        parent_genome_id TEXT,
        lineage_id TEXT NOT NULL,
        stage TEXT NOT NULL CHECK(stage IN ('research','arena','candidate','paper_probation')),
        family TEXT NOT NULL,
        unconstrained INTEGER NOT NULL CHECK(unconstrained IN (0, 1)),
        genome_json TEXT NOT NULL,
        latest_metrics_json TEXT,
        ablation_json TEXT,
        guardrail_evidence_json TEXT,
        wfo_json TEXT,
        cpcv_json TEXT,
        stress_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_research_genomes_lineage ON research_genomes(lineage_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS research_arena_sessions (
        id TEXT PRIMARY KEY,
        dataset_id TEXT NOT NULL,
        dataset_kind TEXT NOT NULL,
        dataset_sha TEXT NOT NULL,
        speed_mode TEXT NOT NULL CHECK(speed_mode IN ('realtime','accelerated','batch')),
        state TEXT NOT NULL CHECK(state IN ('ready','running','paused','completed','halted','cancelled')),
        revision INTEGER NOT NULL DEFAULT 1,
        tape_cursor INTEGER NOT NULL DEFAULT 0,
        total_bars INTEGER NOT NULL,
        halted_at_seq INTEGER,
        final_ledger_hash TEXT,
        genome_ids_json TEXT NOT NULL,
        standings_json TEXT NOT NULL,
        telemetry_json TEXT NOT NULL,
        events_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS research_candidates (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES research_runs(id),
        genome_id TEXT NOT NULL REFERENCES research_genomes(genome_id),
        artifact_hash TEXT NOT NULL,
        eligible INTEGER NOT NULL CHECK(eligible IN (0, 1)),
        recommended_stage TEXT NOT NULL CHECK(recommended_stage IN ('research','arena','candidate','paper_probation')),
        primary_reason TEXT,
        reasons_json TEXT NOT NULL,
        compatible_contract_dto_json TEXT,
        evidence_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_research_candidates_run ON research_candidates(run_id, created_at DESC);
    `);

    const ensureColumn = (table: string, column: string, definition: string) => {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: unknown }>;
      if (!cols.some((c) => String(c.name) === column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      }
    };
    ensureColumn('research_runs', 'checkpoint_json', 'TEXT');
    ensureColumn('research_trials', 'trial_key', 'TEXT');
    ensureColumn('research_trials', 'genome_json', 'TEXT');
    ensureColumn('research_trials', 'trial_evidence_json', 'TEXT');
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_research_trials_run_trial_key
      ON research_trials(run_id, trial_key)
      WHERE trial_key IS NOT NULL;
    `);
  }

  /**
   * `rsi/seeds/*.json` 공개 합성 시드 7종을 `research_genomes`에 `INSERT OR IGNORE`로 멱등 등록한다.
   * 시드 파일 읽기 또는 `JSON.parse`/스키마 검증 실패 시 비보안 `RESEARCH_SERVICE_UNAVAILABLE`(503) 예외를 던진다.
   */
  private loadFrozenSeedsIdempotent(seedsDir: string): void {
    if (!existsSync(seedsDir)) return;
    let files: string[];
    try {
      files = readdirSync(seedsDir)
        .filter((f) => f.endsWith('.json'))
        .sort();
    } catch (err) {
      throw new ResearchHttpError(
        503,
        'RESEARCH_SERVICE_UNAVAILABLE',
        `연구 시드 디렉터리를 읽지 못했습니다: ${err instanceof Error ? err.message : String(err)}`,
        { causeCode: 'SEED_DIR_READ_ERROR' },
      );
    }

    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO research_genomes (
        genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
        genome_json, latest_metrics_json, ablation_json, guardrail_evidence_json,
        wfo_json, cpcv_json, stress_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'research', ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)
    `);

    this.inTransaction(() => {
      for (const fileName of files) {
        const fullPath = path.join(seedsDir, fileName);
        const lst = lstatSync(fullPath, { throwIfNoEntry: false });
        if (!lst || lst.isSymbolicLink() || !lst.isFile()) continue;

        let raw: unknown;
        try {
          raw = JSON.parse(readFileSync(fullPath, 'utf8')) as unknown;
        } catch (err) {
          throw new ResearchHttpError(
            503,
            'RESEARCH_SERVICE_UNAVAILABLE',
            `연구 시드 JSON 파싱에 실패했습니다(${fileName}): ${err instanceof Error ? err.message : String(err)}`,
            { causeCode: 'SEED_JSON_PARSE_ERROR', fileName },
          );
        }

        const validated = validateStrategyGenome(raw);
        if (!validated.ok) {
          throw new ResearchHttpError(
            503,
            'RESEARCH_SERVICE_UNAVAILABLE',
            `연구 시드 게놈 검증에 실패했습니다(${fileName}): ${validated.errors.join('; ')}`,
            { causeCode: 'SEED_VALIDATION_ERROR', fileName },
          );
        }

        const genome = validated.genome;
        const lineageId = `lin-seed-${genome.id.slice(0, 12)}`;
        stmt.run(
          genome.id,
          genome.parentId,
          lineageId,
          genome.family,
          genome.risk.unconstrained ? 1 : 0,
          JSON.stringify(genome),
          now,
          now,
        );
      }
    });
  }

  /**
   * 미만료(`lease_expires_at > now`) lease 및 유예 기간(`QUEUED_ORPHAN_GRACE_MS`) 이내 신규 `queued` run은 보존하고,
   * 만료된 `running` run(`lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= now`)과
   * 만료/유예 경과 고아 `queued` run(`updated_at < now - queuedOrphanGraceMs`)만
   * 자동 재개 없이 `failed`(`INTERRUPTED_REQUIRES_VERIFY`)로 즉시 회수한다.
   */
  reclaimExpiredAndOrphanRuns(nowOverrideMs?: number): number {
    if (this.closed) return 0;
    const nowMs = nowOverrideMs ?? this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const queuedCutoffMs = nowMs - this.queuedOrphanGraceMs;

    return this.inTransaction(() => {
      const activeRows = this.db
        .prepare(
          `SELECT id, state, revision, lease_owner, lease_expires_at, updated_at
           FROM research_runs
           WHERE state IN ('running', 'queued')`,
        )
        .all() as Array<{
        id: unknown;
        state: unknown;
        revision: unknown;
        lease_owner: unknown;
        lease_expires_at: unknown;
        updated_at: unknown;
      }>;

      let recovered = 0;
      for (const row of activeRows) {
        const runId = String(row.id);
        const state = String(row.state);
        const revision = Number(row.revision);
        const leaseOwner = row.lease_owner === null ? null : String(row.lease_owner);
        const leaseExpiresAt = row.lease_expires_at === null ? null : String(row.lease_expires_at);
        const updatedAt = String(row.updated_at ?? '');

        let shouldReclaim = false;
        if (state === 'running') {
          if (leaseOwner === null || leaseExpiresAt === null) {
            shouldReclaim = true;
          } else {
            const expMs = Date.parse(leaseExpiresAt);
            if (!Number.isFinite(expMs) || expMs <= nowMs) {
              shouldReclaim = true;
            }
          }
        } else if (state === 'queued') {
          if (leaseExpiresAt !== null) {
            const expMs = Date.parse(leaseExpiresAt);
            if (!Number.isFinite(expMs) || expMs <= nowMs) {
              shouldReclaim = true;
            }
          } else {
            const updatedMs = Date.parse(updatedAt);
            if (!Number.isFinite(updatedMs) || updatedMs < queuedCutoffMs) {
              shouldReclaim = true;
            }
          }
        }

        if (!shouldReclaim) {
          continue;
        }

        const updateRes = this.db
          .prepare(
            `UPDATE research_runs
             SET state = 'failed',
                 error_code = 'INTERRUPTED_REQUIRES_VERIFY',
                 lease_owner = NULL,
                 lease_expires_at = NULL,
                 fencing_token = fencing_token + 1,
                 revision = revision + 1,
                 updated_at = ?
             WHERE id = ?
               AND state = ?
               AND revision = ?`,
          )
          .run(nowIso, runId, state, revision);

        if (Number(updateRes.changes ?? 0) === 0) {
          continue;
        }

        this.db
          .prepare(
            `UPDATE research_trials
             SET status = 'failed', gate_failures_json = ?
             WHERE run_id = ? AND status = 'registered'`,
          )
          .run(JSON.stringify(['INTERRUPTED_REQUIRES_VERIFY']), runId);

        this.appendEventInternal(
          runId,
          'RUN_INTERRUPTED_RECOVERY',
          {
            errorCode: 'INTERRUPTED_REQUIRES_VERIFY',
            message:
              '이전 실행 프로세스 중단, 고아 대기열 유예 경과 또는 lease 만료가 감지되어 자동 재개 없이 검증 필요 상태로 전환했습니다.',
          },
          nowIso,
        );
        recovered += 1;
      }
      return recovered;
    });
  }

  /**
   * 부팅 시 만료된 `running` run과 유예 경과 고아 `queued` run만 회수한다.
   */
  recoverInterruptedRunsOnBoot(): number {
    return this.reclaimExpiredAndOrphanRuns();
  }

  private inTransaction<T>(fn: () => T): T {
    if (this.inTx) {
      return fn();
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.inTx = true;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 롤백 실패 무시
      }
      throw err;
    } finally {
      this.inTx = false;
    }
  }

  private appendEventInternal(
    runId: string,
    eventType: string,
    payload: Record<string, unknown>,
    now = new Date(this.nowFn()).toISOString(),
  ): ResearchRunEventRecord {
    const seqRow = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM research_run_events WHERE run_id = ?')
      .get(runId) as { max_seq: unknown } | undefined;
    const nextSeq = Number(seqRow?.max_seq ?? 0) + 1;
    this.db
      .prepare(
        `INSERT INTO research_run_events (run_id, seq, event_type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(runId, nextSeq, eventType, JSON.stringify(payload), now);
    return {
      runId,
      seq: nextSeq,
      eventType,
      payload,
      createdAt: now,
    };
  }

  appendRunEvent(runId: string, eventType: string, payload: Record<string, unknown>): ResearchRunEventRecord {
    return this.inTransaction(() => this.appendEventInternal(runId, eventType, payload));
  }

  private mapRunRow(row: Record<string, unknown>): ResearchRunRecord {
    return {
      id: String(row.id),
      idempotencyKey: row.idempotency_key === null ? null : String(row.idempotency_key),
      requestHash: String(row.request_hash),
      state: String(row.state) as ResearchRunState,
      revision: Number(row.revision),
      leaseOwner: row.lease_owner === null ? null : String(row.lease_owner),
      leaseExpiresAt: row.lease_expires_at === null ? null : String(row.lease_expires_at),
      fencingToken: Number(row.fencing_token),
      datasetId: String(row.dataset_id) as ResearchDatasetId,
      datasetKind: String(row.dataset_kind) as DatasetKind,
      datasetSha: row.dataset_sha === null ? null : String(row.dataset_sha),
      seed: String(row.seed),
      mode: String(row.mode) as ResearchRunMode,
      budgetPreset: String(row.budget_preset) as ResearchBudgetPreset,
      parentGenomeId: row.parent_genome_id === null ? null : String(row.parent_genome_id),
      config: JSON.parse(String(row.config_json)) as Record<string, unknown>,
      progress: JSON.parse(String(row.progress_json)) as ResearchRunProgress,
      checkpoint: parseJsonOrNull<ResearchRunCheckpoint>(row.checkpoint_json),
      summary: parseJsonOrNull<ResearchRunSummary>(row.summary_json),
      errorCode: row.error_code === null ? null : String(row.error_code),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapGenomeRow(row: Record<string, unknown>): ResearchGenomeRecord {
    return {
      genomeId: String(row.genome_id),
      parentGenomeId: row.parent_genome_id === null ? null : String(row.parent_genome_id),
      lineageId: String(row.lineage_id),
      stage: String(row.stage) as PromotionStage,
      family: String(row.family) as StrategyFamily,
      unconstrained: Number(row.unconstrained) === 1,
      genome: JSON.parse(String(row.genome_json)) as StrategyGenomeV1,
      latestMetrics: parseJsonOrNull<EvaluationResult>(row.latest_metrics_json),
      ablation: parseJsonOrNull<AblationReport>(row.ablation_json),
      guardrailEvidence: parseJsonOrNull<GuardrailEvidence[]>(row.guardrail_evidence_json),
      wfo: parseJsonOrNull<WalkForwardReport>(row.wfo_json),
      cpcv: parseJsonOrNull<CpcvDiagnosticReport>(row.cpcv_json),
      stress: parseJsonOrNull<StressMatrixSummary>(row.stress_json),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapTrialRow(row: Record<string, unknown>): ResearchTrialRecord {
    return {
      trialId: String(row.trial_id),
      runId: String(row.run_id),
      trialKey:
        row.trial_key === null || row.trial_key === undefined ? null : String(row.trial_key),
      lineageId: String(row.lineage_id),
      genomeId: String(row.genome_id),
      parentGenomeId: row.parent_genome_id === null ? null : String(row.parent_genome_id),
      family: String(row.family) as StrategyFamily,
      unconstrained: Number(row.unconstrained) === 1,
      status: String(row.status) as ResearchTrialStatus,
      trainScore: row.train_score === null ? null : Number(row.train_score),
      holdoutScore: row.holdout_score === null ? null : Number(row.holdout_score),
      metricVector: parseJsonOrNull<MetricVector6>(row.metric_vector_json),
      hardGatesPassed:
        row.hard_gates_passed === null ? null : Number(row.hard_gates_passed) === 1,
      gateFailures: parseJsonOrNull<string[]>(row.gate_failures_json) ?? [],
      genome: parseJsonOrNull<StrategyGenomeV1>(row.genome_json),
      trialEvidence: parseJsonOrNull<ResearchTrialEvidenceSnapshot>(row.trial_evidence_json),
      createdAt: String(row.created_at),
    };
  }

  private mapArenaRow(row: Record<string, unknown>): ResearchArenaSessionRecord {
    return {
      id: String(row.id),
      datasetId: String(row.dataset_id) as ResearchDatasetId,
      datasetKind: String(row.dataset_kind) as DatasetKind,
      datasetSha: String(row.dataset_sha),
      speedMode: String(row.speed_mode) as ArenaSpeedMode,
      state: String(row.state) as ArenaSessionState,
      revision: Number(row.revision),
      tapeCursor: Number(row.tape_cursor),
      totalBars: Number(row.total_bars),
      haltedAtSeq: row.halted_at_seq === null ? null : Number(row.halted_at_seq),
      finalLedgerHash: row.final_ledger_hash === null ? null : String(row.final_ledger_hash),
      genomeIds: JSON.parse(String(row.genome_ids_json)) as string[],
      standings: JSON.parse(String(row.standings_json)) as ArenaStandingEntry[],
      telemetry: JSON.parse(String(row.telemetry_json)) as Record<string, unknown>,
      events: JSON.parse(String(row.events_json)) as ArenaEventEntry[],
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapCandidateRow(row: Record<string, unknown>): ResearchCandidateRecord {
    return {
      id: String(row.id),
      runId: String(row.run_id),
      genomeId: String(row.genome_id),
      artifactHash: String(row.artifact_hash),
      eligible: Number(row.eligible) === 1,
      recommendedStage: String(row.recommended_stage) as PromotionStage,
      primaryReason:
        row.primary_reason === null ? null : (String(row.primary_reason) as PromotionRejectionCode),
      reasons: JSON.parse(String(row.reasons_json)) as PromotionRejectionCode[],
      compatibleContractDto: parseJsonOrNull<CompatibleContractDto>(
        row.compatible_contract_dto_json,
      ),
      evidence: JSON.parse(String(row.evidence_json)) as Record<string, unknown>,
      createdAt: String(row.created_at),
    };
  }

  /**
   * 실패·취소·등록 상태를 모두 포함한 누적 시행 횟수(`N_cumulative`)를 반환한다.
   */
  countCumulativeTrials(): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM research_trials')
      .get() as { cnt: unknown };
    return Number(row.cnt ?? 0);
  }

  /**
   * 현재 라운드(`run_id != currentRunId`)를 제외한 타 라운드의 누적 시행 횟수를 반환한다.
   * 구형 체크포인트 재개 폴백 시 현재 라운드의 기등록 시행을 중복 합산하지 않기 위해 사용한다.
   */
  countPriorTrialsExcludingRun(runId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM research_trials WHERE run_id != ?')
      .get(runId) as { cnt: unknown };
    return Number(row.cnt ?? 0);
  }

  countActiveRuns(): number {
    this.reclaimExpiredAndOrphanRuns();
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM research_runs WHERE state IN ('queued','running')")
      .get() as { cnt: unknown };
    return Number(row.cnt ?? 0);
  }

  /**
   * 신규 연구 라운드를 생성하거나 멱등 재응답한다.
   * - `idempotencyKey` 동일 + `requestHash` 동일 → `{ run, replayed: true }`
   * - `idempotencyKey` 동일 + `requestHash` 상이 → `409 IDEMPOTENCY_HASH_MISMATCH`
   * - 활성(`queued`/`running`) 상한 초과 → `429 CONCURRENCY_LIMIT_EXCEEDED`
   */
  createOrReplayRun(req: CreateRunRequest): { run: ResearchRunRecord; replayed: boolean } {
    return this.inTransaction(() => {
      if (req.idempotencyKey !== null) {
        const existingRow = this.db
          .prepare('SELECT * FROM research_runs WHERE idempotency_key = ?')
          .get(req.idempotencyKey) as Record<string, unknown> | undefined;
        if (existingRow) {
          const existing = this.mapRunRow(existingRow);
          if (existing.requestHash !== req.requestHash) {
            throw new ResearchHttpError(
              409,
              'IDEMPOTENCY_HASH_MISMATCH',
              '동일한 idempotencyKey에 서로 다른 요청 본문이 전달되었습니다.',
            );
          }
          return { run: existing, replayed: true };
        }
      }

      const activeCount = this.countActiveRuns();
      if (activeCount >= this.maxConcurrentRuns) {
        throw new ResearchHttpError(
          429,
          'CONCURRENCY_LIMIT_EXCEEDED',
          `동시 실행 상한(${this.maxConcurrentRuns}건)을 초과했습니다.`,
        );
      }

      const now = new Date(this.nowFn()).toISOString();
      const id = `run-${randomUUID()}`;
      const totalIterations = BUDGET_PRESET_ITERATIONS[req.budgetPreset];
      const initialProgress: ResearchRunProgress = {
        completedIterations: 0,
        totalIterations,
        currentGenomeId: req.parentGenomeId,
        championGenomeId: req.parentGenomeId,
        championScore: null,
        championDeterministicHash: null,
        lastTrialId: null,
      };
      const configWithLineage = {
        ...req.config,
        lineageId: req.lineageId,
      };

      this.db
        .prepare(
          `INSERT INTO research_runs (
            id, idempotency_key, request_hash, state, revision,
            lease_owner, lease_expires_at, fencing_token,
            dataset_id, dataset_kind, dataset_sha, seed, mode, budget_preset,
            parent_genome_id, config_json, progress_json, summary_json, error_code,
            created_at, updated_at
          ) VALUES (?, ?, ?, 'queued', 1, NULL, NULL, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
        )
        .run(
          id,
          req.idempotencyKey,
          req.requestHash,
          req.datasetId,
          req.datasetKind,
          req.datasetSha,
          req.seed,
          req.mode,
          req.budgetPreset,
          req.parentGenomeId,
          JSON.stringify(configWithLineage),
          JSON.stringify(initialProgress),
          now,
          now,
        );

      this.appendEventInternal(
        id,
        'RUN_QUEUED',
        {
          datasetId: req.datasetId,
          seed: req.seed,
          mode: req.mode,
          budgetPreset: req.budgetPreset,
          parentGenomeId: req.parentGenomeId,
          lineageId: req.lineageId,
          totalIterations,
        },
        now,
      );

      const created = this.getRun(id)!;
      return { run: created, replayed: false };
    });
  }

  /**
   * `queued` 상태의 run에 lease 및 fencingToken을 부여하고 `running`으로 전이한다.
   */
  acquireRunLease(runId: string, leaseMs = 60_000): ResearchRunRecord | null {
    return this.inTransaction(() => {
      const row = this.db
        .prepare('SELECT * FROM research_runs WHERE id = ?')
        .get(runId) as Record<string, unknown> | undefined;
      if (!row) return null;
      const run = this.mapRunRow(row);
      if (run.state !== 'queued') return null;

      const nowMs = this.nowFn();
      const nowIso = new Date(nowMs).toISOString();
      const expiresIso = new Date(nowMs + leaseMs).toISOString();
      const nextFencing = run.fencingToken + 1;

      this.db
        .prepare(
          `UPDATE research_runs
           SET state = 'running',
               lease_owner = ?,
               lease_expires_at = ?,
               fencing_token = ?,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ? AND state = 'queued'`,
        )
        .run(this.instanceId, expiresIso, nextFencing, nowIso, runId);

      this.appendEventInternal(
        runId,
        'RUN_STARTED',
        { fencingToken: nextFencing, leaseExpiresAt: expiresIso },
        nowIso,
      );
      return this.getRun(runId);
    });
  }

  /**
   * 활성 실행 중인 run의 `lease_owner`와 `fencing_token` 소유권을 검증한 뒤 `lease_expires_at`을 연장한다.
   */
  renewRunLease(params: {
    runId: string;
    fencingToken: number;
    leaseOwner?: string;
    leaseMs?: number;
  }): boolean {
    if (this.closed) return false;
    return this.inTransaction(() => {
      const owner = params.leaseOwner ?? this.instanceId;
      const nowMs = this.nowFn();
      const nowIso = new Date(nowMs).toISOString();
      const expiresIso = new Date(nowMs + (params.leaseMs ?? 60_000)).toISOString();
      const res = this.db
        .prepare(
          `UPDATE research_runs
           SET lease_expires_at = ?,
               updated_at = ?
           WHERE id = ?
             AND state = 'running'
             AND lease_owner = ?
             AND fencing_token = ?`,
        )
        .run(expiresIso, nowIso, params.runId, owner, params.fencingToken);
      return Number(res.changes ?? 0) > 0;
    });
  }

  /**
   * 평가/결과 열람 전 시행(trial)을 `status='registered'`로 사전 등록하고 누적 시행 수를 반환한다.
   * - 동일 `(run_id, trial_key)`가 이미 `status='scored'` 상태이면 재등록·재평가를 생략하고 기존 채점 레코드를 반환한다.
   * - 직전 `pause`로 중단된 동일 `(run_id, trial_key)` 미완성 행(`status='cancelled' | 'registered'`)이 있으면
   *   중복 행을 추가하지 않고 해당 행을 `registered`로 재활성화한다.
   */
  registerTrialBeforeEval(params: {
    runId: string;
    fencingToken: number;
    iteration: number;
    trialKey?: string;
    lineageId: string;
    genome: StrategyGenomeV1;
    genomeId: string;
    parentGenomeId: string | null;
    family: StrategyFamily;
    unconstrained: boolean;
    leaseMs?: number;
  }): {
    allowed: boolean;
    trialId: string | null;
    cumulativeTrials: number;
    runState: ResearchRunState;
    reusedScoredTrial?: ResearchTrialRecord | null;
  } {
    return this.inTransaction(() => {
      const check = validateStrategyGenome(params.genome);
      if (!check.ok || check.genome.id !== params.genomeId) {
        throw new ResearchHttpError(
          400,
          'INVALID_TRIAL_GENOME',
          `사전 등록 게놈 검증 실패(genomeId=${params.genomeId}).`,
        );
      }

      const row = this.db
        .prepare('SELECT * FROM research_runs WHERE id = ?')
        .get(params.runId) as Record<string, unknown> | undefined;
      if (!row) {
        return {
          allowed: false,
          trialId: null,
          cumulativeTrials: this.countCumulativeTrials(),
          runState: 'failed',
          reusedScoredTrial: null,
        };
      }
      const run = this.mapRunRow(row);
      if (
        run.state !== 'running' ||
        run.leaseOwner !== this.instanceId ||
        run.fencingToken !== params.fencingToken
      ) {
        return {
          allowed: false,
          trialId: null,
          cumulativeTrials: this.countCumulativeTrials(),
          runState: run.state,
          reusedScoredTrial: null,
        };
      }

      const nowMs = this.nowFn();
      const nowIso = new Date(nowMs).toISOString();
      const expiresIso = new Date(nowMs + (params.leaseMs ?? 60_000)).toISOString();
      const normalizedTrialKey =
        typeof params.trialKey === 'string' && params.trialKey.trim().length > 0
          ? params.trialKey.trim()
          : null;

      if (normalizedTrialKey !== null) {
        const existingTrialRow = this.db
          .prepare('SELECT * FROM research_trials WHERE run_id = ? AND trial_key = ?')
          .get(params.runId, normalizedTrialKey) as Record<string, unknown> | undefined;

        if (existingTrialRow) {
          const existingTrial = this.mapTrialRow(existingTrialRow);
          if (existingTrial.genomeId !== check.genome.id) {
            throw new ResearchHttpError(
              500,
              'TRIAL_GENOME_ID_MISMATCH',
              `결정론 trial_key(${normalizedTrialKey})의 기존 genome_id(${existingTrial.genomeId})와 요청 genomeId(${check.genome.id})가 일치하지 않습니다.`,
            );
          }

          this.db
            .prepare(
              `UPDATE research_runs
               SET lease_expires_at = ?, updated_at = ?
               WHERE id = ? AND state = 'running' AND lease_owner = ? AND fencing_token = ?`,
            )
            .run(expiresIso, nowIso, params.runId, this.instanceId, params.fencingToken);

          if (existingTrial.status === 'scored') {
            return {
              allowed: true,
              trialId: existingTrial.trialId,
              cumulativeTrials:
                existingTrial.trialEvidence?.nCumulative ?? this.countCumulativeTrials(),
              runState: 'running',
              reusedScoredTrial: existingTrial,
            };
          }

          this.db
            .prepare(
              `UPDATE research_trials
               SET status = 'registered',
                   parent_genome_id = ?,
                   family = ?,
                   unconstrained = ?,
                   genome_json = ?
               WHERE trial_id = ? AND run_id = ?`,
            )
            .run(
              params.parentGenomeId,
              params.family,
              params.unconstrained ? 1 : 0,
              JSON.stringify(check.genome),
              existingTrial.trialId,
              params.runId,
            );

          return {
            allowed: true,
            trialId: existingTrial.trialId,
            cumulativeTrials: this.countCumulativeTrials(),
            runState: 'running',
            reusedScoredTrial: null,
          };
        }
      }

      const trialId = `trial-${params.runId}-${params.iteration}-${randomUUID().slice(0, 8)}`;

      this.db
        .prepare(
          `INSERT INTO research_trials (
            trial_id, run_id, trial_key, lineage_id, genome_id, parent_genome_id,
            family, unconstrained, status,
            train_score, holdout_score, metric_vector_json, hard_gates_passed, gate_failures_json,
            genome_json, trial_evidence_json,
            created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'registered', NULL, NULL, NULL, NULL, NULL, ?, NULL, ?)`,
        )
        .run(
          trialId,
          params.runId,
          normalizedTrialKey,
          params.lineageId,
          check.genome.id,
          params.parentGenomeId,
          params.family,
          params.unconstrained ? 1 : 0,
          JSON.stringify(check.genome),
          nowIso,
        );

      this.db
        .prepare(
          `UPDATE research_runs
           SET lease_expires_at = ?, updated_at = ?
           WHERE id = ? AND state = 'running' AND lease_owner = ? AND fencing_token = ?`,
        )
        .run(expiresIso, nowIso, params.runId, this.instanceId, params.fencingToken);

      const cumulativeTrials = this.countCumulativeTrials();
      this.appendEventInternal(
        params.runId,
        'TRIAL_REGISTERED',
        {
          trialId,
          trialKey: normalizedTrialKey,
          iteration: params.iteration,
          genomeId: check.genome.id,
          parentGenomeId: params.parentGenomeId,
          nCumulative: cumulativeTrials,
        },
        nowIso,
      );

      return {
        allowed: true,
        trialId,
        cumulativeTrials,
        runState: 'running',
        reusedScoredTrial: null,
      };
    });
  }

  /**
   * 사전 등록된 개별 시행(기준선 `iteration=0` 또는 가드레일 유도 내부 시행 포함)을 채점 완료(`status='scored'`)로 기록한다.
   * 등록 당시 `genome_id`와 채점 대상 `genome.id`가 100% 일치하지 않으면 즉시 예외를 던진다.
   */
  scoreRegisteredTrial(params: {
    runId: string;
    fencingToken: number;
    trialId: string;
    lineageId: string;
    genome: StrategyGenomeV1;
    parentGenomeId: string | null;
    trainScore: number;
    holdoutScore: number | null;
    evaluation: EvaluationResult;
    ablation: AblationReport | null;
    guardrailEvidence: GuardrailEvidence[];
    wfo: WalkForwardReport;
    cpcv: CpcvDiagnosticReport | null;
    stress: StressMatrixSummary;
    trialEvidence: ResearchTrialEvidenceSnapshot;
    checkpoint?: ResearchRunCheckpoint;
  }): boolean {
    return this.inTransaction(() => {
      const check = validateStrategyGenome(params.genome);
      if (!check.ok) {
        throw new ResearchHttpError(
          500,
          'INVALID_SCORED_GENOME',
          `채점 게놈 검증 실패: ${check.errors.join('; ')}`,
        );
      }

      const row = this.db
        .prepare('SELECT * FROM research_runs WHERE id = ?')
        .get(params.runId) as Record<string, unknown> | undefined;
      if (!row) return false;
      const run = this.mapRunRow(row);
      if (
        run.state !== 'running' ||
        run.leaseOwner !== this.instanceId ||
        run.fencingToken !== params.fencingToken
      ) {
        this.db
          .prepare("UPDATE research_trials SET status = 'cancelled' WHERE trial_id = ? AND status = 'registered'")
          .run(params.trialId);
        return false;
      }

      const trialRow = this.db
        .prepare('SELECT genome_id, status FROM research_trials WHERE trial_id = ? AND run_id = ?')
        .get(params.trialId, params.runId) as { genome_id: unknown; status: unknown } | undefined;
      if (!trialRow) {
        throw new ResearchHttpError(
          500,
          'UNREGISTERED_TRIAL_SCORING_FORBIDDEN',
          `사전 등록되지 않은 trial(${params.trialId})은 채점할 수 없습니다.`,
        );
      }
      if (String(trialRow.genome_id) !== check.genome.id) {
        throw new ResearchHttpError(
          500,
          'TRIAL_GENOME_ID_MISMATCH',
          `사전 등록된 genome_id(${String(trialRow.genome_id)})와 채점된 genome.id(${check.genome.id})가 일치하지 않습니다.`,
        );
      }
      if (String(trialRow.status) !== 'registered') {
        throw new ResearchHttpError(
          500,
          'INVALID_TRIAL_STATE_FOR_SCORING',
          `trial(${params.trialId}) 상태('${String(trialRow.status)}')에서는 채점할 수 없습니다.`,
        );
      }

      const now = new Date(this.nowFn()).toISOString();

      this.upsertGenomeInternal({
        genome: check.genome,
        parentGenomeId: params.parentGenomeId,
        lineageId: params.lineageId,
        stage: 'research',
        latestMetrics: params.evaluation,
        ablation: params.ablation,
        guardrailEvidence: params.guardrailEvidence,
        wfo: params.wfo,
        cpcv: params.cpcv,
        stress: params.stress,
        now,
      });

      this.db
        .prepare(
          `UPDATE research_trials
           SET status = 'scored',
               train_score = ?,
               holdout_score = ?,
               metric_vector_json = ?,
               hard_gates_passed = ?,
               gate_failures_json = ?,
               genome_json = ?,
               trial_evidence_json = ?
           WHERE trial_id = ? AND run_id = ? AND genome_id = ? AND status = 'registered'`,
        )
        .run(
          params.trainScore,
          params.holdoutScore,
          JSON.stringify(params.evaluation.metricVector),
          params.evaluation.hardGatesPassed ? 1 : 0,
          JSON.stringify(params.evaluation.gateFailures),
          JSON.stringify(check.genome),
          JSON.stringify(params.trialEvidence),
          params.trialId,
          params.runId,
          check.genome.id,
        );

      if (params.checkpoint) {
        this.db
          .prepare(
            `UPDATE research_runs
             SET checkpoint_json = ?, updated_at = ?
             WHERE id = ? AND state = 'running' AND lease_owner = ? AND fencing_token = ?`,
          )
          .run(
            JSON.stringify(params.checkpoint),
            now,
            params.runId,
            this.instanceId,
            params.fencingToken,
          );
      }

      return true;
    });
  }

  /**
   * 단일 iteration 채점 완료 시 게놈·계통수 노드·trial 점수·진행률·체크포인트·이벤트를 원자적으로 영속 기록한다.
   * 등록된 `genome_id`와 채점된 `genome.id`의 100% 일치를 강제 검증한다.
   */
  recordScoredIteration(params: {
    runId: string;
    fencingToken: number;
    trialId: string;
    iteration: number;
    hypothesis: string;
    lineageId: string;
    genome: StrategyGenomeV1;
    parentGenomeId: string | null;
    trainScore: number;
    holdoutScore: number | null;
    evaluation: EvaluationResult;
    ablation: AblationReport | null;
    guardrailEvidence: GuardrailEvidence[];
    wfo: WalkForwardReport;
    cpcv: CpcvDiagnosticReport;
    stress: StressMatrixSummary;
    trialEvidence: ResearchTrialEvidenceSnapshot;
    checkpoint: ResearchRunCheckpoint;
    acceptedAsChampion: boolean;
    championGenomeId: string;
    championScore: number;
    championDeterministicHash: string;
  }): boolean {
    return this.inTransaction(() => {
      const check = validateStrategyGenome(params.genome);
      if (!check.ok) {
        throw new ResearchHttpError(
          500,
          'INVALID_SCORED_GENOME',
          `채점 게놈 검증 실패: ${check.errors.join('; ')}`,
        );
      }

      const row = this.db
        .prepare('SELECT * FROM research_runs WHERE id = ?')
        .get(params.runId) as Record<string, unknown> | undefined;
      if (!row) return false;
      const run = this.mapRunRow(row);
      if (
        run.state !== 'running' ||
        run.leaseOwner !== this.instanceId ||
        run.fencingToken !== params.fencingToken
      ) {
        this.db
          .prepare("UPDATE research_trials SET status = 'cancelled' WHERE trial_id = ? AND status = 'registered'")
          .run(params.trialId);
        return false;
      }

      const trialRow = this.db
        .prepare('SELECT genome_id, status FROM research_trials WHERE trial_id = ? AND run_id = ?')
        .get(params.trialId, params.runId) as { genome_id: unknown; status: unknown } | undefined;
      if (!trialRow) {
        throw new ResearchHttpError(
          500,
          'UNREGISTERED_TRIAL_SCORING_FORBIDDEN',
          `사전 등록되지 않은 trial(${params.trialId})은 채점할 수 없습니다.`,
        );
      }
      if (String(trialRow.genome_id) !== check.genome.id) {
        throw new ResearchHttpError(
          500,
          'TRIAL_GENOME_ID_MISMATCH',
          `사전 등록된 genome_id(${String(trialRow.genome_id)})와 채점된 genome.id(${check.genome.id})가 일치하지 않습니다.`,
        );
      }
      const prevStatus = String(trialRow.status);
      if (prevStatus !== 'registered' && prevStatus !== 'scored') {
        throw new ResearchHttpError(
          500,
          'INVALID_TRIAL_STATE_FOR_SCORING',
          `trial(${params.trialId}) 상태('${prevStatus}')에서는 채점할 수 없습니다.`,
        );
      }

      const now = new Date(this.nowFn()).toISOString();

      this.upsertGenomeInternal({
        genome: check.genome,
        parentGenomeId: params.parentGenomeId,
        lineageId: params.lineageId,
        stage: 'research',
        latestMetrics: params.evaluation,
        ablation: params.ablation,
        guardrailEvidence: params.guardrailEvidence,
        wfo: params.wfo,
        cpcv: params.cpcv,
        stress: params.stress,
        now,
      });

      this.db
        .prepare(
          `UPDATE research_trials
           SET status = 'scored',
               train_score = ?,
               holdout_score = ?,
               metric_vector_json = ?,
               hard_gates_passed = ?,
               gate_failures_json = ?,
               genome_json = ?,
               trial_evidence_json = ?
           WHERE trial_id = ? AND run_id = ? AND genome_id = ?`,
        )
        .run(
          params.trainScore,
          params.holdoutScore,
          JSON.stringify(params.evaluation.metricVector),
          params.evaluation.hardGatesPassed ? 1 : 0,
          JSON.stringify(params.evaluation.gateFailures),
          JSON.stringify(check.genome),
          JSON.stringify(params.trialEvidence),
          params.trialId,
          params.runId,
          check.genome.id,
        );

      const nextProgress: ResearchRunProgress = {
        completedIterations: params.iteration,
        totalIterations: run.progress.totalIterations,
        currentGenomeId: check.genome.id,
        championGenomeId: params.championGenomeId,
        championScore: params.championScore,
        championDeterministicHash: params.championDeterministicHash,
        lastTrialId: params.trialId,
      };

      this.db
        .prepare(
          `UPDATE research_runs
           SET progress_json = ?,
               checkpoint_json = ?,
               updated_at = ?
           WHERE id = ? AND state = 'running' AND lease_owner = ? AND fencing_token = ?`,
        )
        .run(
          JSON.stringify(nextProgress),
          JSON.stringify(params.checkpoint),
          now,
          params.runId,
          this.instanceId,
          params.fencingToken,
        );

      this.appendEventInternal(
        params.runId,
        'ITERATION_SCORED',
        {
          iteration: params.iteration,
          trialId: params.trialId,
          genomeId: check.genome.id,
          parentGenomeId: params.parentGenomeId,
          hypothesis: params.hypothesis,
          trainScore: params.trainScore,
          holdoutScore: params.holdoutScore,
          hardGatesPassed: params.evaluation.hardGatesPassed,
          acceptedAsChampion: params.acceptedAsChampion,
          championGenomeId: params.championGenomeId,
          nCumulative: params.evaluation.nCumulative,
        },
        now,
      );

      return true;
    });
  }

  /**
   * 연구 라운드를 정상 완료(또는 표본 부족 진단 완료) 상태로 전환한다.
   */
  completeRun(params: {
    runId: string;
    fencingToken: number;
    datasetSha: string | null;
    summary: ResearchRunSummary;
    errorCode?: string | null;
    diagnosticEvent?: { eventType: string; payload: Record<string, unknown> };
  }): ResearchRunRecord | null {
    return this.inTransaction(() => {
      const row = this.db
        .prepare('SELECT * FROM research_runs WHERE id = ?')
        .get(params.runId) as Record<string, unknown> | undefined;
      if (!row) return null;
      const run = this.mapRunRow(row);
      if (
        run.state !== 'running' ||
        run.leaseOwner !== this.instanceId ||
        run.fencingToken !== params.fencingToken
      ) {
        return run;
      }

      const now = new Date(this.nowFn()).toISOString();
      const nextProgress: ResearchRunProgress = {
        ...run.progress,
        completedIterations: params.summary.completedIterations,
        championGenomeId: params.summary.championGenomeId,
        championScore: params.summary.championScore,
        championDeterministicHash: params.summary.championHash,
      };

      if (params.diagnosticEvent) {
        this.appendEventInternal(
          params.runId,
          params.diagnosticEvent.eventType,
          params.diagnosticEvent.payload,
          now,
        );
      }

      this.db
        .prepare(
          `UPDATE research_runs
           SET state = 'completed',
               dataset_sha = COALESCE(?, dataset_sha),
               progress_json = ?,
               summary_json = ?,
               error_code = ?,
               lease_owner = NULL,
               lease_expires_at = NULL,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          params.datasetSha,
          JSON.stringify(nextProgress),
          JSON.stringify(params.summary),
          params.errorCode ?? null,
          now,
          params.runId,
        );

      this.appendEventInternal(
        params.runId,
        'RUN_COMPLETED',
        {
          status: params.summary.status,
          reasonCode: params.summary.reasonCode ?? null,
          championGenomeId: params.summary.championGenomeId,
          championHash: params.summary.championHash,
          championScore: params.summary.championScore,
          nCumulative: params.summary.nCumulative,
        },
        now,
      );

      return this.getRun(params.runId);
    });
  }

  /**
   * 연구 라운드를 실패(`TIMEOUT` 등) 상태로 전환하고 lease를 해제한다.
   */
  failRun(params: {
    runId: string;
    fencingToken?: number;
    errorCode: string;
    message: string;
  }): ResearchRunRecord | null {
    return this.inTransaction(() => {
      const row = this.db
        .prepare('SELECT * FROM research_runs WHERE id = ?')
        .get(params.runId) as Record<string, unknown> | undefined;
      if (!row) return null;
      const run = this.mapRunRow(row);
      if (
        params.fencingToken !== undefined &&
        run.fencingToken !== params.fencingToken
      ) {
        return run;
      }
      if (run.state === 'completed' || run.state === 'cancelled' || run.state === 'failed') {
        return run;
      }

      const now = new Date(this.nowFn()).toISOString();
      this.db
        .prepare(
          `UPDATE research_trials
           SET status = 'failed', gate_failures_json = ?
           WHERE run_id = ? AND status = 'registered'`,
        )
        .run(JSON.stringify([params.errorCode]), params.runId);

      this.db
        .prepare(
          `UPDATE research_runs
           SET state = 'failed',
               error_code = ?,
               lease_owner = NULL,
               lease_expires_at = NULL,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(params.errorCode, now, params.runId);

      this.appendEventInternal(
        params.runId,
        'RUN_FAILED',
        { errorCode: params.errorCode, message: params.message },
        now,
      );
      return this.getRun(params.runId);
    });
  }

  /**
   * CAS(`expectedRevision`) 검증을 거쳐 실행 중인 라운드를 `paused`로 전환한다.
   */
  pauseRun(runId: string, expectedRevision?: number): ResearchRunRecord {
    return this.inTransaction(() => {
      const run = this.getRunOrThrow(runId);
      if (expectedRevision !== undefined && expectedRevision !== run.revision) {
        throw new ResearchHttpError(
          409,
          'REVISION_CONFLICT',
          `expectedRevision(${expectedRevision})이 현재 revision(${run.revision})과 일치하지 않습니다.`,
          { expectedRevision, currentRevision: run.revision },
        );
      }
      if (run.state !== 'queued' && run.state !== 'running') {
        throw new ResearchHttpError(
          409,
          'INVALID_RUN_STATE_TRANSITION',
          `현재 상태('${run.state}')에서는 일시정지할 수 없습니다.`,
        );
      }

      const now = new Date(this.nowFn()).toISOString();
      this.db
        .prepare("UPDATE research_trials SET status = 'cancelled' WHERE run_id = ? AND status = 'registered'")
        .run(runId);

      const pauseRes = this.db
        .prepare(
          `UPDATE research_runs
           SET state = 'paused',
               lease_owner = NULL,
               lease_expires_at = NULL,
               fencing_token = fencing_token + 1,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ? AND revision = ?`,
        )
        .run(now, runId, run.revision);

      if (Number(pauseRes.changes ?? 0) === 0) {
        throw new ResearchHttpError(
          409,
          'REVISION_CONFLICT',
          `일시정지 중 동시 revision 충돌이 발생했습니다(${runId}).`,
        );
      }

      this.appendEventInternal(
        runId,
        'RUN_PAUSED',
        { completedIterations: run.progress.completedIterations },
        now,
      );
      return this.getRun(runId)!;
    });
  }

  /**
   * CAS(`expectedRevision`) 및 동시 실행 상한을 검증한 뒤 `paused` 라운드를 `queued`로 전환한다.
   */
  resumeRun(runId: string, expectedRevision?: number): ResearchRunRecord {
    return this.inTransaction(() => {
      const run = this.getRunOrThrow(runId);
      if (expectedRevision !== undefined && expectedRevision !== run.revision) {
        throw new ResearchHttpError(
          409,
          'REVISION_CONFLICT',
          `expectedRevision(${expectedRevision})이 현재 revision(${run.revision})과 일치하지 않습니다.`,
          { expectedRevision, currentRevision: run.revision },
        );
      }
      if (run.state !== 'paused') {
        throw new ResearchHttpError(
          409,
          'INVALID_RUN_STATE_TRANSITION',
          `현재 상태('${run.state}')에서는 재개할 수 없습니다.`,
        );
      }
      if (this.countActiveRuns() >= this.maxConcurrentRuns) {
        throw new ResearchHttpError(
          429,
          'CONCURRENCY_LIMIT_EXCEEDED',
          `동시 실행 상한(${this.maxConcurrentRuns}건)을 초과했습니다.`,
        );
      }

      const now = new Date(this.nowFn()).toISOString();
      const resumeRes = this.db
        .prepare(
          `UPDATE research_runs
           SET state = 'queued',
               fencing_token = fencing_token + 1,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ? AND revision = ? AND state = 'paused'`,
        )
        .run(now, runId, run.revision);

      if (Number(resumeRes.changes ?? 0) === 0) {
        throw new ResearchHttpError(
          409,
          'REVISION_CONFLICT',
          `재개 중 동시 revision 충돌이 발생했습니다(${runId}).`,
        );
      }

      this.appendEventInternal(
        runId,
        'RUN_RESUMED',
        { resumeFromIteration: run.progress.completedIterations },
        now,
      );
      return this.getRun(runId)!;
    });
  }

  /**
   * 연구 라운드를 취소하고 이미 채점된 부분 결과(trials/genomes/events)를 보존한다.
   * 이미 `cancelled` 상태인 run에 대한 재취소 요청은 멱등 `200 OK`(`replayed: true`)를 반환한다.
   */
  cancelRun(
    runId: string,
    expectedRevision?: number,
  ): { run: ResearchRunRecord; replayed: boolean } {
    return this.inTransaction(() => {
      const run = this.getRunOrThrow(runId);

      if (run.state === 'cancelled') {
        if (
          expectedRevision !== undefined &&
          expectedRevision !== run.revision &&
          expectedRevision !== run.revision - 1
        ) {
          throw new ResearchHttpError(
            409,
            'REVISION_CONFLICT',
            `expectedRevision(${expectedRevision})이 취소된 라운드 revision(${run.revision})과 일치하지 않습니다.`,
            { expectedRevision, currentRevision: run.revision },
          );
        }
        return { run, replayed: true };
      }

      if (expectedRevision !== undefined && expectedRevision !== run.revision) {
        throw new ResearchHttpError(
          409,
          'REVISION_CONFLICT',
          `expectedRevision(${expectedRevision})이 현재 revision(${run.revision})과 일치하지 않습니다.`,
          { expectedRevision, currentRevision: run.revision },
        );
      }

      if (run.state === 'completed' || run.state === 'failed') {
        throw new ResearchHttpError(
          409,
          'INVALID_RUN_STATE_TRANSITION',
          `이미 종료된 상태('${run.state}')의 라운드는 취소할 수 없습니다.`,
        );
      }

      const now = new Date(this.nowFn()).toISOString();
      this.db
        .prepare("UPDATE research_trials SET status = 'cancelled' WHERE run_id = ? AND status = 'registered'")
        .run(runId);

      const partialSummary: ResearchRunSummary = run.summary ?? {
        status: 'cancelled',
        reasonCode: 'USER_CANCELLED',
        datasetId: run.datasetId,
        datasetKind: run.datasetKind,
        datasetSha: run.datasetSha,
        tradingDays: 0,
        trainDays: 0,
        holdoutDays: 0,
        completedIterations: run.progress.completedIterations,
        totalIterations: run.progress.totalIterations,
        championGenomeId: run.progress.championGenomeId,
        championHash: run.progress.championDeterministicHash ?? run.progress.championGenomeId,
        championScore: run.progress.championScore,
        championHoldoutScore: null,
        nBudget: Math.max(1, run.progress.completedIterations),
        nCumulative: Math.max(1, this.countCumulativeTrials()),
      };

      const cancelRes = this.db
        .prepare(
          `UPDATE research_runs
           SET state = 'cancelled',
               summary_json = ?,
               lease_owner = NULL,
               lease_expires_at = NULL,
               fencing_token = fencing_token + 1,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ? AND revision = ?`,
        )
        .run(JSON.stringify(partialSummary), now, runId, run.revision);

      if (Number(cancelRes.changes ?? 0) === 0) {
        throw new ResearchHttpError(
          409,
          'REVISION_CONFLICT',
          `취소 중 동시 revision 충돌이 발생했습니다(${runId}).`,
        );
      }

      this.appendEventInternal(
        runId,
        'RUN_CANCELLED',
        {
          completedIterations: run.progress.completedIterations,
          preservedChampionGenomeId: run.progress.championGenomeId,
        },
        now,
      );

      return { run: this.getRun(runId)!, replayed: false };
    });
  }

  getRun(runId: string): ResearchRunRecord | null {
    const row = this.db
      .prepare('SELECT * FROM research_runs WHERE id = ?')
      .get(runId) as Record<string, unknown> | undefined;
    return row ? this.mapRunRow(row) : null;
  }

  getRunOrThrow(runId: string): ResearchRunRecord {
    const run = this.getRun(runId);
    if (!run) {
      throw new ResearchHttpError(404, 'RUN_NOT_FOUND', `연구 라운드를 찾을 수 없습니다(${runId}).`);
    }
    return run;
  }

  listRuns(options: { limit?: number; state?: ResearchRunState } = {}): ResearchRunRecord[] {
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
    const rows = options.state
      ? (this.db
          .prepare('SELECT * FROM research_runs WHERE state = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
          .all(options.state, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM research_runs ORDER BY created_at DESC, rowid DESC LIMIT ?')
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapRunRow(r));
  }

  listRunEventsAfter(runId: string, afterSeq = 0): {
    run: ResearchRunRecord;
    lastSeq: number;
    events: ResearchRunEventRecord[];
  } {
    const run = this.getRunOrThrow(runId);
    const rows = this.db
      .prepare(
        `SELECT run_id, seq, event_type, payload_json, created_at
         FROM research_run_events
         WHERE run_id = ? AND seq > ?
         ORDER BY seq ASC`,
      )
      .all(runId, afterSeq) as Array<Record<string, unknown>>;

    const maxRow = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM research_run_events WHERE run_id = ?')
      .get(runId) as { max_seq: unknown };

    const events = rows.map((r) => ({
      runId: String(r.run_id),
      seq: Number(r.seq),
      eventType: String(r.event_type),
      payload: JSON.parse(String(r.payload_json)) as Record<string, unknown>,
      createdAt: String(r.created_at),
    }));

    return {
      run,
      lastSeq: Number(maxRow.max_seq ?? 0),
      events,
    };
  }

  listTrialsForRun(runId: string): ResearchTrialRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM research_trials WHERE run_id = ? ORDER BY rowid ASC')
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTrialRow(r));
  }

  /**
   * 특정 `run_id` 내에서 `status = 'scored'`로 채점 완료된 해당 `genome_id`의 시행 레코드를 조회한다.
   */
  getScoredTrialForRunAndGenome(runId: string, genomeId: string): ResearchTrialRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM research_trials
         WHERE run_id = ? AND genome_id = ? AND status = 'scored'
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(runId, genomeId) as Record<string, unknown> | undefined;
    return row ? this.mapTrialRow(row) : null;
  }

  private upsertGenomeInternal(params: {
    genome: StrategyGenomeV1;
    parentGenomeId: string | null;
    lineageId: string;
    stage: PromotionStage;
    latestMetrics?: EvaluationResult | null;
    ablation?: AblationReport | null;
    guardrailEvidence?: GuardrailEvidence[] | null;
    wfo?: WalkForwardReport | null;
    cpcv?: CpcvDiagnosticReport | null;
    stress?: StressMatrixSummary | null;
    now?: string;
  }): void {
    if (!(ALLOWED_PROMOTION_STAGES as readonly string[]).includes(params.stage)) {
      throw new ResearchHttpError(400, 'INVALID_STAGE', '허용되지 않는 승격 단계입니다.');
    }
    const now = params.now ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO research_genomes (
          genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
          genome_json, latest_metrics_json, ablation_json, guardrail_evidence_json,
          wfo_json, cpcv_json, stress_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(genome_id) DO UPDATE SET
          latest_metrics_json = COALESCE(excluded.latest_metrics_json, research_genomes.latest_metrics_json),
          ablation_json = COALESCE(excluded.ablation_json, research_genomes.ablation_json),
          guardrail_evidence_json = COALESCE(excluded.guardrail_evidence_json, research_genomes.guardrail_evidence_json),
          wfo_json = COALESCE(excluded.wfo_json, research_genomes.wfo_json),
          cpcv_json = COALESCE(excluded.cpcv_json, research_genomes.cpcv_json),
          stress_json = COALESCE(excluded.stress_json, research_genomes.stress_json),
          updated_at = excluded.updated_at`,
      )
      .run(
        params.genome.id,
        params.parentGenomeId,
        params.lineageId,
        params.stage,
        params.genome.family,
        params.genome.risk.unconstrained ? 1 : 0,
        JSON.stringify(params.genome),
        params.latestMetrics ? JSON.stringify(params.latestMetrics) : null,
        params.ablation ? JSON.stringify(params.ablation) : null,
        params.guardrailEvidence ? JSON.stringify(params.guardrailEvidence) : null,
        params.wfo ? JSON.stringify(params.wfo) : null,
        params.cpcv ? JSON.stringify(params.cpcv) : null,
        params.stress ? JSON.stringify(params.stress) : null,
        now,
        now,
      );
  }

  /**
   * 외부 요청으로 전달된 게놈을 엄격 검증 후 등록한다.
   */
  saveGenome(input: {
    rawGenome: unknown;
    parentGenomeId?: string | null;
    lineageId?: string;
  }): ResearchGenomeRecord {
    let candidateObj = input.rawGenome;
    if (
      typeof candidateObj === 'object' &&
      candidateObj !== null &&
      !Array.isArray(candidateObj) &&
      (candidateObj as Record<string, unknown>).id === undefined
    ) {
      const draft = candidateObj as Omit<StrategyGenomeV1, 'id'>;
      candidateObj = { ...draft, id: computeGenomeId(draft) };
    }

    const check = validateStrategyGenome(candidateObj);
    if (!check.ok) {
      throw new ResearchHttpError(
        400,
        'INVALID_GENOME',
        `전략 게놈 스키마 검증 실패: ${check.errors.join('; ')}`,
      );
    }

    const genome = check.genome;
    const parentGenomeId =
      input.parentGenomeId !== undefined ? input.parentGenomeId : genome.parentId;
    let lineageId = input.lineageId;
    if (!lineageId) {
      if (parentGenomeId) {
        const parentRec = this.getGenome(parentGenomeId);
        lineageId = parentRec ? parentRec.lineageId : `lin-${genome.id.slice(0, 12)}`;
      } else {
        lineageId = `lin-${genome.id.slice(0, 12)}`;
      }
    }

    this.inTransaction(() => {
      this.upsertGenomeInternal({
        genome,
        parentGenomeId,
        lineageId: lineageId!,
        stage: 'research',
      });
    });

    return this.getGenome(genome.id)!;
  }

  saveGenomeAblation(genomeId: string, ablation: AblationReport): void {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE research_genomes SET ablation_json = ?, updated_at = ? WHERE genome_id = ?')
      .run(JSON.stringify(ablation), now, genomeId);
  }

  getGenome(genomeId: string): ResearchGenomeRecord | null {
    const row = this.db
      .prepare('SELECT * FROM research_genomes WHERE genome_id = ?')
      .get(genomeId) as Record<string, unknown> | undefined;
    return row ? this.mapGenomeRow(row) : null;
  }

  getGenomeOrThrow(genomeId: string): ResearchGenomeRecord {
    const rec = this.getGenome(genomeId);
    if (!rec) {
      throw new ResearchHttpError(
        404,
        'GENOME_NOT_FOUND',
        `전략 게놈을 찾을 수 없습니다(${genomeId}).`,
      );
    }
    return rec;
  }

  listChildGenomes(parentGenomeId: string): ResearchGenomeRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM research_genomes WHERE parent_genome_id = ? ORDER BY created_at ASC')
      .all(parentGenomeId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapGenomeRow(r));
  }

  listGenomes(options: {
    stage?: PromotionStage;
    lineageId?: string;
    family?: StrategyFamily;
    limit?: number;
  } = {}): ResearchGenomeRecord[] {
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 100)));
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (options.stage) {
      clauses.push('stage = ?');
      args.push(options.stage);
    }
    if (options.lineageId) {
      clauses.push('lineage_id = ?');
      args.push(options.lineageId);
    }
    if (options.family) {
      clauses.push('family = ?');
      args.push(options.family);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    args.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM research_genomes ${whereSql} ORDER BY updated_at DESC, rowid DESC LIMIT ?`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapGenomeRow(r));
  }

  /**
   * Arena 세션을 생성한다.
   */
  createArenaSession(session: ResearchArenaSessionRecord): ResearchArenaSessionRecord {
    this.db
      .prepare(
        `INSERT INTO research_arena_sessions (
          id, dataset_id, dataset_kind, dataset_sha, speed_mode, state,
          revision, tape_cursor, total_bars, halted_at_seq, final_ledger_hash,
          genome_ids_json, standings_json, telemetry_json, events_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.datasetId,
        session.datasetKind,
        session.datasetSha,
        session.speedMode,
        session.state,
        session.revision,
        session.tapeCursor,
        session.totalBars,
        session.haltedAtSeq,
        session.finalLedgerHash,
        JSON.stringify(session.genomeIds),
        JSON.stringify(session.standings),
        JSON.stringify(session.telemetry),
        JSON.stringify(session.events),
        session.createdAt,
        session.updatedAt,
      );
    return this.getArenaSession(session.id)!;
  }

  /**
   * Arena 세션 상태·커서를 SQL CAS(`WHERE id = ? AND revision = ?`, `revision = revision + 1`)로 원자 갱신한다.
   * `changes === 0`이면 즉시 `409 Conflict` (`REVISION_CONFLICT`) 예외를 던진다.
   */
  updateArenaSession(
    session: Omit<ResearchArenaSessionRecord, 'revision'>,
    expectedRevision: number,
  ): ResearchArenaSessionRecord {
    return this.inTransaction(() => {
      const result = this.db
        .prepare(
          `UPDATE research_arena_sessions
           SET state = ?,
               revision = revision + 1,
               tape_cursor = ?,
               halted_at_seq = ?,
               final_ledger_hash = ?,
               standings_json = ?,
               telemetry_json = ?,
               events_json = ?,
               updated_at = ?
           WHERE id = ? AND revision = ?`,
        )
        .run(
          session.state,
          session.tapeCursor,
          session.haltedAtSeq,
          session.finalLedgerHash,
          JSON.stringify(session.standings),
          JSON.stringify(session.telemetry),
          JSON.stringify(session.events),
          session.updatedAt,
          session.id,
          expectedRevision,
        );

      if (Number(result.changes ?? 0) === 0) {
        const current = this.getArenaSession(session.id);
        if (!current) {
          throw new ResearchHttpError(
            404,
            'ARENA_NOT_FOUND',
            `Arena 세션을 찾을 수 없습니다(${session.id}).`,
          );
        }
        throw new ResearchHttpError(
          409,
          'REVISION_CONFLICT',
          `expectedRevision(${expectedRevision})이 현재 revision(${current.revision})과 일치하지 않습니다.`,
          { expectedRevision, currentRevision: current.revision },
        );
      }

      return this.getArenaSession(session.id)!;
    });
  }

  getArenaSession(arenaId: string): ResearchArenaSessionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM research_arena_sessions WHERE id = ?')
      .get(arenaId) as Record<string, unknown> | undefined;
    return row ? this.mapArenaRow(row) : null;
  }

  getArenaSessionOrThrow(arenaId: string): ResearchArenaSessionRecord {
    const session = this.getArenaSession(arenaId);
    if (!session) {
      throw new ResearchHttpError(
        404,
        'ARENA_NOT_FOUND',
        `Arena 세션을 찾을 수 없습니다(${arenaId}).`,
      );
    }
    return session;
  }

  listArenaSessions(options: { limit?: number; state?: ArenaSessionState } = {}): ResearchArenaSessionRecord[] {
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 50)));
    const rows = options.state
      ? (this.db
          .prepare(
            'SELECT * FROM research_arena_sessions WHERE state = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
          )
          .all(options.state, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM research_arena_sessions ORDER BY created_at DESC, rowid DESC LIMIT ?')
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapArenaRow(r));
  }

  /**
   * 불변 승격 후보(Candidate) 레코드를 생성한다.
   */
  insertCandidate(candidate: ResearchCandidateRecord): ResearchCandidateRecord {
    if (!(ALLOWED_PROMOTION_STAGES as readonly string[]).includes(candidate.recommendedStage)) {
      throw new ResearchHttpError(400, 'INVALID_STAGE', '허용되지 않는 추천 승격 단계입니다.');
    }
    this.db
      .prepare(
        `INSERT INTO research_candidates (
          id, run_id, genome_id, artifact_hash, eligible, recommended_stage,
          primary_reason, reasons_json, compatible_contract_dto_json, evidence_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        candidate.id,
        candidate.runId,
        candidate.genomeId,
        candidate.artifactHash,
        candidate.eligible ? 1 : 0,
        candidate.recommendedStage,
        candidate.primaryReason,
        JSON.stringify(candidate.reasons),
        candidate.compatibleContractDto ? JSON.stringify(candidate.compatibleContractDto) : null,
        JSON.stringify(candidate.evidence),
        candidate.createdAt,
      );
    return this.getCandidate(candidate.id)!;
  }

  getCandidate(candidateId: string): ResearchCandidateRecord | null {
    const row = this.db
      .prepare('SELECT * FROM research_candidates WHERE id = ?')
      .get(candidateId) as Record<string, unknown> | undefined;
    return row ? this.mapCandidateRow(row) : null;
  }

  listCandidates(options: { limit?: number; eligible?: boolean } = {}): ResearchCandidateRecord[] {
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 50)));
    const rows =
      options.eligible !== undefined
        ? (this.db
            .prepare(
              'SELECT * FROM research_candidates WHERE eligible = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
            )
            .all(options.eligible ? 1 : 0, limit) as Array<Record<string, unknown>>)
        : (this.db
            .prepare('SELECT * FROM research_candidates ORDER BY created_at DESC, rowid DESC LIMIT ?')
            .all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapCandidateRow(r));
  }

  getOverviewCounts(): {
    genomes: number;
    seeds: number;
    runs: number;
    activeRuns: number;
    completedRuns: number;
    trialsCumulative: number;
    arenaSessions: number;
    candidates: number;
  } {
    this.reclaimExpiredAndOrphanRuns();
    const countQuery = (sql: string) =>
      Number((this.db.prepare(sql).get() as { cnt: unknown }).cnt ?? 0);
    return {
      genomes: countQuery('SELECT COUNT(*) AS cnt FROM research_genomes'),
      seeds: countQuery("SELECT COUNT(*) AS cnt FROM research_genomes WHERE lineage_id LIKE 'lin-seed-%'"),
      runs: countQuery('SELECT COUNT(*) AS cnt FROM research_runs'),
      activeRuns: countQuery("SELECT COUNT(*) AS cnt FROM research_runs WHERE state IN ('queued','running')"),
      completedRuns: countQuery("SELECT COUNT(*) AS cnt FROM research_runs WHERE state = 'completed'"),
      trialsCumulative: countQuery('SELECT COUNT(*) AS cnt FROM research_trials'),
      arenaSessions: countQuery('SELECT COUNT(*) AS cnt FROM research_arena_sessions'),
      candidates: countQuery('SELECT COUNT(*) AS cnt FROM research_candidates'),
    };
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
