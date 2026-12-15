// 迁移目录的**唯一**解析入口。
//
// 为什么必须收敛成一处：drizzle 的 migrator 只认文件系统路径，而
// `Paths.migrationsDir`（platform/configuration/installationPaths.ts:108）指的是**源码树里**的
// `packages/backend/db/migrations`——`bun --compile` 出来的单二进制里没有这个
// 目录，.sql 与 meta/_journal.json 都嵌在可执行文件内部。于是每个要开库的入口
// 都得先「IS_EMBEDDED 时解包到 ~/.agent-workflow/runtime/migrations」。
//
// 这段前置此前被逐字抄了六遍（cli/start.ts、cli/user.ts、cli/auth.ts、
// cli/restore.ts、routes/restore.ts 各一份，措辞还各有出入），而
// `backup` / `migrate` / `migration-report` / `package` 四处**漏抄**——发行版
// 上这四条命令因此全部当场失败，报一句与它们毫无关系的
// `Can't find meta/_journal.json file`（2026-08-25 在 dist 二进制上实测）。
// 判据与回归防护见 packages/backend/tests/cli-embedded-migrations.test.ts。

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import {
  embeddedPostgresqlMigrationBundleDigest,
  embeddedSqliteMigrationBundleDigest,
  extractMigrationsTo,
  extractPostgresqlMigrationsTo,
  IS_EMBEDDED,
} from '@/embed'
import { Paths } from '@/platform/configuration/installationPaths'

const SHA256_PREFIX = 'sha256:'
const HEX64_PATTERN = /^[a-f0-9]{64}$/

/**
 * RFC-705 T2a: Normalize `sha256:<hex64>` bundle digests to a filesystem-safe directory segment
 * (stripping `:` which is illegal on Windows NTFS) and reject malformed values fail-closed.
 */
export function safeMigrationBundleCacheSegment(bundleDigest: string): string | null {
  const trimmed = bundleDigest.trim()
  const hex = trimmed.startsWith(SHA256_PREFIX) ? trimmed.slice(SHA256_PREFIX.length) : trimmed
  return HEX64_PATTERN.test(hex) ? hex : null
}

/**
 * RFC-705 T2a: Optional test-only content-addressed extraction cache (active ONLY when
 * `AW_TEST_FIXTURE_CACHE_DIR` is explicitly set to an absolute path and `opts.force !== true`).
 * Uses a unique sibling temp dir + atomic `renameSync` so concurrent compiled CLI/E2E workers
 * never corrupt `meta/_journal.json`, falling back cleanly to per-home extraction on any error.
 */
async function resolveCachedEmbeddedMigrationsDir(input: {
  readonly provider: 'sqlite' | 'postgresql'
  readonly bundleDigest: string
  readonly extractTo: (dir: string) => Promise<number>
  readonly onExtracted?: (count: number, dir: string) => void
  readonly env?: Readonly<Record<string, string | undefined>>
}): Promise<string | null> {
  const cacheRoot = (input.env ?? process.env).AW_TEST_FIXTURE_CACHE_DIR
  if (!cacheRoot || !isAbsolute(cacheRoot)) return null
  const safeDigest = safeMigrationBundleCacheSegment(input.bundleDigest)
  if (safeDigest === null) return null

  const parentDir = join(cacheRoot, 'embedded-migrations', input.provider)
  const targetDir = join(parentDir, safeDigest)
  const readyMarker = join(targetDir, '.ready')
  const journalPath = join(targetDir, 'meta', '_journal.json')
  if (existsSync(readyMarker) && existsSync(journalPath)) {
    return targetDir
  }

  mkdirSync(parentDir, { recursive: true })
  const tmpDir = `${targetDir}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    const count = await input.extractTo(tmpDir)
    writeFileSync(join(tmpDir, '.bundle-digest'), `${input.bundleDigest}\n`, 'utf8')
    writeFileSync(readyMarker.replace(targetDir, tmpDir), `${safeDigest}\n`, 'utf8')
    try {
      renameSync(tmpDir, targetDir)
      input.onExtracted?.(count, targetDir)
      return targetDir
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      rmSync(tmpDir, { recursive: true, force: true })
      if (
        (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EPERM' || code === 'EBUSY') &&
        existsSync(readyMarker) &&
        existsSync(journalPath)
      ) {
        return targetDir
      }
      return null
    }
  } catch {
    rmSync(tmpDir, { recursive: true, force: true })
    return null
  }
}

export interface ResolveMigrationsOptions {
  /**
   * 即使目录已存在也重新解包。恢复链路（cli/restore.ts、system-operations 的 inbound/http/restoreRoutes.ts）
   * 用它：那两处要在**校验一个外来 tarball 的迁移代次**之前保证本地这份是完整的。
   */
  readonly force?: boolean
  /**
   * 真正发生了解包时回调：写出的文件数 + 目标目录。`start.ts` 用它记时长与条数。
   * 目录也一并给出，免得调用方再拼一次那个路径——「谁都能自己拼」正是这段前置
   * 被抄了六遍的起点。
   */
  readonly onExtracted?: (count: number, dir: string) => void
}

/**
 * 返回一个 drizzle migrator 能直接用的迁移目录路径。
 *
 * - 源码树运行：就是 `Paths.migrationsDir`，不碰盘。
 * - 单二进制运行：解包到 `~/.agent-workflow/runtime/migrations` 并返回它。
 *   默认只在缺 `meta/_journal.json` 时解包——判据用**那个文件**而不是目录本身，
 *   因为上一次解包被中断时目录会存在但内容不全，只看目录会把半截状态当成好的。
 */
export async function resolveMigrationsFolder(
  opts: ResolveMigrationsOptions = {},
): Promise<string> {
  if (!IS_EMBEDDED) return Paths.migrationsDir
  if (opts.force !== true) {
    const cached = await resolveCachedEmbeddedMigrationsDir({
      provider: 'sqlite',
      bundleDigest: embeddedSqliteMigrationBundleDigest(),
      extractTo: extractMigrationsTo,
      onExtracted: opts.onExtracted,
    })
    if (cached !== null) return cached
  }
  const dir = join(Paths.root, 'runtime', 'migrations')
  if (opts.force === true || !existsSync(join(dir, 'meta', '_journal.json'))) {
    const count = await extractMigrationsTo(dir)
    opts.onExtracted?.(count, dir)
  }
  return dir
}

/**
 * Resolve the independent PostgreSQL migration history. A compiled binary
 * writes a content marker only after the complete bundle was extracted, so a
 * newer binary or an interrupted extraction can never reuse a stale history.
 */
export async function resolvePostgresqlMigrationsFolder(
  opts: ResolveMigrationsOptions = {},
): Promise<string> {
  if (!IS_EMBEDDED) return Paths.postgresqlMigrationsDir
  const expectedDigest = embeddedPostgresqlMigrationBundleDigest()
  if (opts.force !== true) {
    const cached = await resolveCachedEmbeddedMigrationsDir({
      provider: 'postgresql',
      bundleDigest: expectedDigest,
      extractTo: extractPostgresqlMigrationsTo,
      onExtracted: opts.onExtracted,
    })
    if (cached !== null) return cached
  }
  const dir = join(Paths.root, 'runtime', 'postgresql-migrations')
  const marker = join(dir, '.bundle-digest')
  const currentDigest = existsSync(marker) ? readFileSync(marker, 'utf8').trim() : ''
  if (
    opts.force === true ||
    expectedDigest.length === 0 ||
    currentDigest !== expectedDigest ||
    !existsSync(join(dir, 'meta', '_journal.json'))
  ) {
    const count = await extractPostgresqlMigrationsTo(dir)
    if (expectedDigest.length > 0) await Bun.write(marker, `${expectedDigest}\n`)
    opts.onExtracted?.(count, dir)
  }
  return dir
}
