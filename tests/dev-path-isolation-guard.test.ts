import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  assertNormalDevNotTargetingExternalProdDirs,
  prepareIsolatedDevEnvironment,
} from '../scripts/dev.ts';
import {
  resolveCanonicalPhysicalPath,
  resolveFixedProtectedLiveDirs,
  SqliteBackupError,
} from '../server/backup.ts';

function withTempSandbox(prefix: string, fn: (rootDir: string) => void): void {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  try {
    fn(rootDir);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}

const isSymlinkForbidden = (err: unknown): boolean =>
  err instanceof SqliteBackupError && err.code === 'BACKUP_SYMLINK_FORBIDDEN';

test('resolveCanonicalPhysicalPath: 끊어진 심볼릭 링크(단일·다단 상대·조상 경로) 해석 및 순환 링크 Fail-Closed (#435)', () => {
  withTempSandbox('gon-stock03-canonical-symlink-', (rootDir) => {
    const uncreatedTarget = join(rootDir, 'uncreated-prod', 'paper-forward');
    const danglingLeaf = join(rootDir, 'dangling-leaf');
    symlinkSync(uncreatedTarget, danglingLeaf);
    assert.equal(resolveCanonicalPhysicalPath(danglingLeaf), uncreatedTarget);
    assert.equal(
      resolveCanonicalPhysicalPath(join(danglingLeaf, '2027-01-04', 'ledger.jsonl')),
      join(uncreatedTarget, '2027-01-04', 'ledger.jsonl'),
    );

    // 실존 심볼릭 링크 부모 내부의 다단 상대 경로 끊어진 심볼릭 링크(POSIX namei 부모 realpath 해석)
    const realParent = join(rootDir, 'nested', 'real-dir');
    mkdirSync(realParent, { recursive: true, mode: 0o700 });
    const aliasParent = join(rootDir, 'alias-parent');
    symlinkSync(realParent, aliasParent);
    symlinkSync('hop2', join(realParent, 'hop1'));
    symlinkSync('../../uncreated-prod/paper-forward', join(realParent, 'hop2'));
    assert.equal(resolveCanonicalPhysicalPath(join(aliasParent, 'hop1', 'sub')), join(uncreatedTarget, 'sub'));

    const loopA = join(rootDir, 'loop-a');
    const loopB = join(rootDir, 'loop-b');
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    assert.throws(() => resolveCanonicalPhysicalPath(loopA), isSymlinkForbidden);
    assert.throws(() => resolveCanonicalPhysicalPath(join(loopA, 'child')), isSymlinkForbidden);
  });
});

test('prepareIsolatedDevEnvironment: 끊어진 심볼릭 링크·조상/사이드카 심볼릭 링크 기동 시 조기 Fail-Closed (#435)', () => {
  withTempSandbox('gon-stock03-isolated-dangling-', (rootDir) => {
    const fakeHome = join(rootDir, 'fake-home');
    const xdgDataHome = join(rootDir, 'xdg-data');
    const baseEnv: NodeJS.ProcessEnv = { HOME: fakeHome, XDG_DATA_HOME: xdgDataHome };

    // 1) 미생성 보호 경로를 가리키는 끊어진 심볼릭 링크 -> 보호 경로 위반으로 조기 차단
    const danglingToHostFp = join(rootDir, 'dangling-host-fp');
    const danglingToXdgData = join(rootDir, 'dangling-xdg-data');
    const danglingToBackups = join(rootDir, 'dangling-host-backups');
    symlinkSync(join(fakeHome, '.local', 'share', 'gon-stock03', 'paper-forward'), danglingToHostFp);
    symlinkSync(join(xdgDataHome, 'gon-stock03', 'data'), danglingToXdgData);
    symlinkSync(join(fakeHome, '.local', 'state', 'gon-stock03', 'backups'), danglingToBackups);

    for (const envPatch of [
      { GON_ALPHA_FORWARD_PAPER_DIR: danglingToHostFp },
      { GON_ALPHA_FORWARD_PAPER_DIR: join(danglingToHostFp, 'child') },
      { STOCK_DATA_DIR: danglingToXdgData },
      { STOCK_BACKUP_DIR: danglingToBackups },
    ] as NodeJS.ProcessEnv[]) {
      assert.throws(
        () => prepareIsolatedDevEnvironment({ env: { ...baseEnv, ...envPatch }, cwd: rootDir, ensureDirectories: false }),
        /격리 개발 모드에서는 보호된 운영 데이터·백업 경로/,
      );
    }

    // 2) 비보호 미생성 타깃 끊어진 심볼릭 링크 및 조상 심볼릭 링크 -> 기동 시 BACKUP_SYMLINK_FORBIDDEN 차단
    const danglingSafeLink = join(rootDir, 'dangling-safe-link');
    symlinkSync(join(rootDir, 'nonexistent-custom-target'), danglingSafeLink);
    const realSafeDir = join(rootDir, 'real-safe-dir');
    mkdirSync(realSafeDir, { recursive: true, mode: 0o700 });
    const symlinkAncestor = join(rootDir, 'symlink-ancestor');
    symlinkSync(realSafeDir, symlinkAncestor);

    for (const envPatch of [
      { GON_ALPHA_FORWARD_PAPER_DIR: danglingSafeLink },
      { GON_ALPHA_FORWARD_PAPER_DIR: join(danglingSafeLink, 'nested') },
      { GON_ALPHA_FORWARD_PAPER_DIR: join(symlinkAncestor, 'paper-forward') },
      { STOCK_DATA_DIR: danglingSafeLink },
      { DATA_DIR: join(symlinkAncestor, 'data') },
      { STOCK_DB: join(danglingSafeLink, 'workspace.sqlite') },
      { STOCK_BACKUP_DIR: danglingSafeLink },
      { BACKUP_DIR: join(symlinkAncestor, 'backups') },
    ] as NodeJS.ProcessEnv[]) {
      assert.throws(
        () => prepareIsolatedDevEnvironment({ env: { ...baseEnv, ...envPatch }, cwd: rootDir, ensureDirectories: false }),
        (err: unknown) => isSymlinkForbidden(err) && err instanceof Error && /격리 개발 모드에서는/.test(err.message),
      );
    }

    // 3) SQLite 본체·사이드카·인접 research.sqlite 및 디렉터리 내부(workspace/research + 사이드카), 기본 격리 경로 심볼릭 링크 조기 차단
    const checkDbDirSymlinkBlocked = (
      label: string,
      buildEnv: (dir: string) => NodeJS.ProcessEnv,
      relativeTarget: string,
      useContaminatedCwd = false,
    ) => {
      const caseRoot = join(rootDir, `db-sym-${label}`);
      const targetDir = useContaminatedCwd ? join(caseRoot, '.local', 'isolated-runtime', 'data') : caseRoot;
      mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      symlinkSync(join(rootDir, `missing-${label}`), join(targetDir, relativeTarget));
      assert.throws(
        () =>
          prepareIsolatedDevEnvironment({
            env: { ...baseEnv, ...buildEnv(targetDir) },
            cwd: useContaminatedCwd ? caseRoot : rootDir,
            ensureDirectories: false,
          }),
        isSymlinkForbidden,
      );
    };

    checkDbDirSymlinkBlocked('stock-db-wal', (d) => {
      const f = join(d, 'custom.sqlite');
      writeFileSync(f, '');
      return { STOCK_DB: f };
    }, 'custom.sqlite-wal');
    checkDbDirSymlinkBlocked('stock-db-adj-research', (d) => {
      const f = join(d, 'custom.sqlite');
      writeFileSync(f, '');
      return { STOCK_DB: f };
    }, 'research.sqlite');
    checkDbDirSymlinkBlocked('stock-db-adj-research-shm', (d) => {
      const f = join(d, 'custom.sqlite');
      writeFileSync(f, '');
      return { STOCK_DB: f };
    }, 'research.sqlite-shm');
    checkDbDirSymlinkBlocked('stock-data-dir-ws', (d) => ({ STOCK_DATA_DIR: d }), 'workspace.sqlite');
    checkDbDirSymlinkBlocked('stock-data-dir-ws-wal', (d) => ({ STOCK_DATA_DIR: d }), 'workspace.sqlite-wal');
    checkDbDirSymlinkBlocked('data-dir-research', (d) => ({ DATA_DIR: d }), 'research.sqlite');
    checkDbDirSymlinkBlocked('data-dir-research-journal', (d) => ({ DATA_DIR: d }), 'research.sqlite-journal');
    checkDbDirSymlinkBlocked('default-data-ws', () => ({}), 'workspace.sqlite', true);
    checkDbDirSymlinkBlocked('default-data-research-wal', () => ({}), 'research.sqlite-wal', true);

    const contaminatedCwd = join(rootDir, 'contaminated-cwd');
    mkdirSync(join(contaminatedCwd, '.local', 'isolated-runtime'), { recursive: true, mode: 0o700 });
    symlinkSync(join(rootDir, 'missing-fp'), join(contaminatedCwd, '.local', 'isolated-runtime', 'paper-forward'));
    assert.throws(
      () => prepareIsolatedDevEnvironment({ env: baseEnv, cwd: contaminatedCwd, ensureDirectories: false }),
      isSymlinkForbidden,
    );

    // 4) 기본 저장소(/home/gon/llm-projects/gon-stock03) cwd에서 미지정 기본 격리 경로는 허용하고, 명시적 보호 경로 지정만 차단(디스크 쓰기 0건)
    const canonicalRepoCwd = '/home/gon/llm-projects/gon-stock03';
    const canonicalPlan = prepareIsolatedDevEnvironment({
      env: baseEnv,
      cwd: canonicalRepoCwd,
      ensureDirectories: false,
    });
    assert.equal(
      canonicalPlan.serverEnv.GON_ALPHA_FORWARD_PAPER_DIR,
      join(canonicalRepoCwd, '.local', 'isolated-runtime', 'paper-forward'),
    );
    assert.equal(
      canonicalPlan.serverEnv.STOCK_DATA_DIR,
      join(canonicalRepoCwd, '.local', 'isolated-runtime', 'data'),
    );
    for (const explicitForbiddenFp of [
      '/home/gon/.local/share/gon-stock03/paper-forward',
      join(fakeHome, '.local', 'share', 'gon-stock03', 'paper-forward'),
      join(canonicalRepoCwd, '.local', 'isolated-runtime', 'paper-forward'),
    ]) {
      assert.throws(
        () =>
          prepareIsolatedDevEnvironment({
            env: { ...baseEnv, GON_ALPHA_FORWARD_PAPER_DIR: explicitForbiddenFp },
            cwd: canonicalRepoCwd,
            ensureDirectories: false,
          }),
        /격리 개발 모드에서는 보호된 운영 데이터·백업 경로/,
      );
    }
  });
});

test('assertNormalDevNotTargetingExternalProdDirs: XDG_DATA_HOME 및 보호 경로 집합을 dev:isolated와 대칭 차단 (#435)', () => {
  withTempSandbox('gon-stock03-normal-dev-xdg-', (rootDir) => {
    const fakeHome = join(rootDir, 'fake-home');
    const xdgDataHome = join(rootDir, 'custom-xdg-share');
    const env: NodeJS.ProcessEnv = { HOME: fakeHome, XDG_DATA_HOME: xdgDataHome };
    const protectedDirs = resolveFixedProtectedLiveDirs({ env, includeProtectedBackupDirs: true });
    const xdgDataDir = join(xdgDataHome, 'gon-stock03', 'data');
    const xdgFpDir = join(xdgDataHome, 'gon-stock03', 'paper-forward');
    assert.ok(protectedDirs.includes(xdgDataDir) && protectedDirs.includes(xdgFpDir));

    const danglingToXdgFp = join(rootDir, 'dangling-to-xdg-fp');
    symlinkSync(xdgFpDir, danglingToXdgFp);

    for (const target of [...protectedDirs, join(xdgDataDir, 'nested'), join(xdgDataHome, 'gon-stock03'), danglingToXdgFp]) {
      assert.throws(
        () => assertNormalDevNotTargetingExternalProdDirs({ env: { ...env, STOCK_DATA_DIR: target }, cwd: rootDir }),
        /개발 모드에서 보호된 운영 데이터·백업 경로/,
      );
      assert.throws(
        () => prepareIsolatedDevEnvironment({ env: { ...env, STOCK_DATA_DIR: target }, cwd: rootDir, ensureDirectories: false }),
        /격리 개발 모드에서는 보호된 운영 데이터·백업 경로/,
      );
    }

    assert.throws(
      () =>
        assertNormalDevNotTargetingExternalProdDirs({
          env: { HOME: fakeHome, XDG_DATA_HOME: '~/tilde-xdg', DATA_DIR: join(fakeHome, 'tilde-xdg', 'gon-stock03', 'data') },
          cwd: rootDir,
        }),
      /개발 모드에서 보호된 운영 데이터·백업 경로/,
    );
    assert.throws(
      () =>
        assertNormalDevNotTargetingExternalProdDirs({
          env: { ...env, STOCK_BACKUP_DIR: join(fakeHome, '.local', 'state', 'gon-stock03', 'backups') },
          cwd: rootDir,
        }),
      /개발 모드에서 보호된 운영 데이터·백업 경로/,
    );
    assert.doesNotThrow(() =>
      assertNormalDevNotTargetingExternalProdDirs({
        env: { ...env, STOCK_DATA_DIR: join(rootDir, 'local-dev-data') },
        cwd: rootDir,
      }),
    );
  });
});
