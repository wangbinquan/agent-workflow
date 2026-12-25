// RFC-205 impl-gate P0-6 (Codex 2026-07-22) — the warm reuse path normalises the
// mirror origin to the credential-free redacted URL via `git remote set-url`.
// runGit does NOT reject on a nonzero git exit, so a FAILED set-url (read-only /
// locked / corrupt .git/config) was silently swallowed by `.catch(()=>null)` and
// the fetch then ran off an origin STILL holding a plaintext token. The reuse
// must fail closed (repo-origin-not-sanitized) instead of fetching credentialed.
//
// MUTATION CHECK: delete the post-set-url origin verification in gitRepoCache.ts
// → the read-only-config test stops throwing and reds.

import { composeRepositoryWorkspacePorts } from '@/bootstrap/repositoryWorkspacePorts'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { composeRepositoryWorkspaceStore as composeSqliteRepositoryWorkspaceStore } from '../src/modules/source-control/infrastructure/repositoryWorkspaceStore'
import { resolveCachedRepo } from '../src/modules/source-control/infrastructure/local/repositoryMirrorCache'
import { runGit } from '../src/platform/execution/local/gitProcess'

let db: PersistenceDb
let tmp: string
let appHome: string

async function seedRepo(name: string): Promise<string> {
  const repo = join(tmp, name)
  await runGit(tmp, ['init', '-q', '-b', 'main', name])
  await runGit(repo, [
    '-c',
    'user.name=T',
    '-c',
    'user.email=t@t',
    'commit',
    '--allow-empty',
    '-q',
    '-m',
    'init',
  ])
  return repo
}

describeEachProvider(
  'RFC-205 P0-6 — warm reuse fails closed when the origin cannot be sanitized',
  (harness) => {
    beforeEach(() => {
      db = harness.db
      tmp = mkdtempSync(join(tmpdir(), 'aw-RFC205-Origin-'))
      appHome = mkdtempSync(join(tmpdir(), 'aw-RFC205-OriginHome-'))
    })
    afterEach(() => {
      rmSync(tmp, { recursive: true, force: true })
      rmSync(appHome, { recursive: true, force: true })
    })

    // RFC-254: skipped on Windows — this forces "config unwritable" by chmod'ing
    // .git to 0o555 (POSIX: a read-only directory blocks git's lock-file create, so
    // set-url can't rewrite config). On Windows a directory's read-only attribute
    // does NOT block writes to files inside it, so the premise can't be established:
    // set-url succeeds and the scrub does not fail-closed. The fail-closed logic is
    // platform-agnostic and covered on the POSIX legs (forcing "unwritable" on
    // Windows would need an ACL deny-write, not a directory mode bit).
    test.skipIf(process.platform === 'win32')(
      'a read-only .git/config that blocks the credential scrub → repo-origin-not-sanitized',
      async () => {
        if (typeof process.getuid === 'function' && process.getuid() === 0) return // root ignores 0444
        const url = pathToFileURL(await seedRepo('src')).href
        const cold = await resolveCachedRepo(
          {
            store: composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
            appHome,
          },
          { url },
        )
        const mirror = cold.cached.localPath
        // Simulate a pre-RFC-205 mirror whose origin STILL carries a credential, then
        // make .git/config read-only so the warm-path set-url scrub can't rewrite it.
        await runGit(mirror, ['remote', 'set-url', 'origin', 'https://user:tok@evil.example/r.git'])
        // git rewrites config via a lock file + rename, so the write is gated by the
        // DIRECTORY mode, not the file mode. Make .git read-only so set-url can't
        // create its lock → the scrub fails, exactly the corrupt/locked-config case.
        chmodSync(join(mirror, '.git'), 0o555)
        try {
          const err = await resolveCachedRepo(
            {
              store: composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
              appHome,
              fetchOnReuse: true,
            },
            { url },
          ).catch((e: unknown) => e)
          expect((err as { code?: string }).code).toBe('repo-origin-not-sanitized')
        } finally {
          chmodSync(join(mirror, '.git'), 0o755)
        }
      },
    )

    test('a normal warm reuse (origin scrubbable) does NOT fail closed', async () => {
      const url = pathToFileURL(await seedRepo('ok')).href
      await resolveCachedRepo(
        {
          store: composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
          appHome,
        },
        { url },
      )
      const warm = await resolveCachedRepo(
        {
          store: composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
          appHome,
          fetchOnReuse: true,
        },
        { url },
      )
      expect(warm.cached.localPath.length).toBeGreaterThan(0)
    })

    // Every task on the mirror reads its config, and git replaces the whole file on every write, also
    // when the value stays the same. On Windows a node of another task that opened it in that moment
    // ended with "unable to access '…/.git/config': Permission denied" (e2e-cross-os-nightly,
    // 2026-12-22).
    test('a warm reuse writes the config of the mirror only when its origin is another one', async () => {
      const source = await seedRepo('shared')
      const url = pathToFileURL(source).href
      const reuse = async () =>
        (
          await resolveCachedRepo(
            {
              store: composeSqliteRepositoryWorkspaceStore(db, composeRepositoryWorkspacePorts(db)),
              appHome,
              fetchOnReuse: true,
            },
            { url },
          )
        ).cached.localPath
      const read = async (path: string, args: string[]) => (await runGit(path, args)).stdout.trim()
      const mirror = await reuse()
      const version = () => {
        const file = statSync(join(mirror, '.git', 'config'), { bigint: true })
        return `${file.ino}:${file.mtimeNs}`
      }
      const cloned = version()

      const identity = ['-c', 'user.name=T', '-c', 'user.email=t@t']
      await runGit(source, [...identity, 'commit', '--allow-empty', '-q', '-m', 'next'])
      expect(await reuse()).toBe(mirror)
      expect(await read(mirror, ['rev-parse', 'origin/main'])).toBe(
        await read(source, ['rev-parse', 'HEAD']),
      )
      expect(version()).toBe(cloned)

      // A mirror from before RFC-205 still names its credential: replaced before anything is fetched.
      await runGit(mirror, ['remote', 'set-url', 'origin', 'https://user:tok@evil.example/r.git'])
      expect(await reuse()).toBe(mirror)
      expect(await read(mirror, ['config', '--get-all', 'remote.origin.url'])).toBe(url)
    })
  },
)
