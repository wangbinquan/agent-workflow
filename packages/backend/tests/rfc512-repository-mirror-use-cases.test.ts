// RFC-512 — 已登记仓库的读取与远端登记（RFC-294 S10）。
//
// 行为（effect 用记录调用的替身）：单机的未知 id、读失败的错误改写、非领域错误原样抛、读的是镜像目录；托管的地址拆不开、登记的地址不合法、
// 登记与刷新的 effect 次序、`created` 两种取值、刷新投影的缺省值。
// 位置与组合文件的形状由一般规则管（rfc515-composition-assembly-only、RFC-376 的分层门）。
import { describe, expect, test } from 'bun:test'

import { gitUrlCacheKeyWith, parseGitUrl } from '@agent-workflow/shared'
import {
  createLocalRepositoryMirrors,
  createRemoteRepositoryMirrors,
  readRegisteredRepository,
} from '@/modules/source-control/application/repositoryMirrors'
import type { CachedRepositoryRecord } from '@/modules/source-control/application/ports/repositoryWorkspaceStore'
import type { RepositoryMirrorRegistration } from '@/modules/source-control/application/ports/repositoryMirrors'
import { DomainError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import { sha1Hex } from '@/platform/contracts/hash'
import { httpStatusOf } from '@/platform/http/errorStatus'

/** RFC-527: the registration of a remote mirror (the hosted factory states its kind). */
function remoteOf(mirrors: { readonly registration: RepositoryMirrorRegistration }) {
  const registration = mirrors.registration
  if (registration.kind !== 'remote') throw new Error('expected a remote registration')
  return registration
}

// ④ Behaviour, through the new factories with recording effects.

const URL = 'https://example.com/acme/widget.git'
const record = (patch: Partial<CachedRepositoryRecord> = {}): CachedRepositoryRecord => ({
  id: 'repo-1',
  urlHash: 'hash',
  urlEnc: 'sealed',
  urlRedacted: 'https://example.com/acme/widget.git',
  localPath: '/mirrors/secret-token-slug',
  defaultBranch: null,
  lastFetchedAt: 0,
  createdAt: 0,
  hasSubmodules: null,
  lastSubmoduleSyncOk: null,
  lastSubmoduleSyncError: null,
  lastAutoRefreshAt: null,
  ...patch,
})
const refsOf = (marker: string) => ({ marker }) as never
/** The fields a domain error carries to the wire. */
const fields = (error: unknown) => {
  const domain = error as DomainError
  return {
    code: domain.code,
    status: httpStatusOf(domain),
    message: domain.message,
    details: domain.details,
  }
}
const caught = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('expected a rejection')
}

function localFixture(read: (path: string) => Promise<unknown>) {
  const calls: string[] = []
  const known = { refs: async () => refsOf('known'), files: async () => refsOf('known') }
  const mirrors = createLocalRepositoryMirrors({
    store: {
      findCachedRepoById: async (id: string) => {
        calls.push(`find ${id}`)
        return id === 'repo-1' ? record() : null
      },
    },
    reads: {
      refs: async (path: string) => {
        calls.push(`refs ${path}`)
        return (await read(path)) as never
      },
      files: async (path: string) => {
        calls.push(`files ${path}`)
        return (await read(path)) as never
      },
    },
    local: known as never,
  })
  return { mirrors, calls, known }
}

describe('RFC-512 ④ 单机：已登记仓库在镜像目录上读', () => {
  test('读的是镜像目录，结果原样交出；`local` 是装配给的已登记目录读取', async () => {
    const { mirrors, calls, known } = localFixture(async (path) => refsOf(path))
    expect(await mirrors.refs('repo-1')).toEqual(refsOf('/mirrors/secret-token-slug'))
    expect(await mirrors.files('repo-1')).toEqual(refsOf('/mirrors/secret-token-slug'))
    expect(calls).toEqual([
      'find repo-1',
      'refs /mirrors/secret-token-slug',
      'find repo-1',
      'files /mirrors/secret-token-slug',
    ])
    expect(mirrors.local).toBe(known as never)
    expect(mirrors.registration).toEqual({ kind: 'mirror-cache' })
  })

  test('未知 id 是 404，不读镜像目录', async () => {
    const { mirrors, calls } = localFixture(async () => refsOf('x'))
    const error = await caught(() => mirrors.refs('repo-9'))
    expect(error).toBeInstanceOf(NotFoundError)
    expect(fields(error)).toEqual({
      code: 'cached-repo-not-found',
      status: 404,
      message: 'cached repo repo-9 not found',
      details: undefined,
    })
    expect(calls).toEqual(['find repo-9'])
  })

  test('读失败的领域错误按仓库 id 改写（码与状态不变，文案不带镜像目录）；其他错误原样抛', async () => {
    const failing = localFixture(async () => {
      throw new DomainError(
        'git-failed',
        'git failed in /mirrors/secret-token-slug',
        'upstream-failed',
      )
    })
    const rewritten = await caught(() => failing.mirrors.files('repo-1'))
    expect(rewritten).toBeInstanceOf(DomainError)
    expect(fields(rewritten)).toEqual({
      code: 'git-failed',
      status: 502,
      message: "cached repo 'repo-1': git-failed",
      details: undefined,
    })
    expect(String((rewritten as Error).message)).not.toContain('/mirrors/')
    const plain = new TypeError('boom')
    const other = localFixture(async () => {
      throw plain
    })
    expect(await caught(() => other.mirrors.refs('repo-1'))).toBe(plain)
  })

  test('readRegisteredRepository 只读一次存储', async () => {
    const seen: string[] = []
    const row = await readRegisteredRepository(
      { findCachedRepoById: async (id) => (seen.push(id), record({ id })) },
      'repo-2',
    )
    expect(row.id).toBe('repo-2')
    expect(seen).toEqual(['repo-2'])
  })
})

function remoteFixture(
  options: {
    readonly unsealed?: string | null
    readonly existing?: boolean
    readonly row?: Partial<CachedRepositoryRecord>
  } = {},
) {
  const calls: string[] = []
  let clock = 1_000
  const rows = new Map<string, CachedRepositoryRecord>([['repo-1', record(options.row)]])
  const mirrors = createRemoteRepositoryMirrors({
    store: {
      findCachedRepoById: async (id: string) => {
        calls.push(`find ${id}`)
        return rows.get(id) ?? null
      },
      findCachedRepoByHash: async (hash: string) => {
        calls.push(`findByHash ${hash}`)
        return options.existing === true ? record() : null
      },
      updateCachedRepo: async (id: string, patch: object) => {
        calls.push(`update ${id} ${JSON.stringify(patch)}`)
        const current = rows.get(id) ?? record({ id })
        rows.set(id, { ...current, ...patch })
      },
      cachedRepoReferenceCount: async (id: string) => {
        calls.push(`count ${id}`)
        return 3
      },
    } as never,
    remote: {
      refs: async (url: string) => (calls.push(`remote.refs ${url}`), refsOf(url)),
      files: async (url: string) => (calls.push(`remote.files ${url}`), refsOf(url)),
      verify: async (url: string) => (calls.push(`verify ${url}`), { defaultBranch: 'main' }),
    },
    cache: {
      unsealUrl: (row) => (
        calls.push(`unseal ${row.id}`),
        options.unsealed === undefined ? URL : options.unsealed
      ),
      ensureIdentity: async (url) => (calls.push(`identity ${url}`), { cachedRepoId: 'repo-7' }),
      invalidateFacets: () => {
        calls.push('invalidate')
      },
      project: (row, count) =>
        (calls.push(`project ${row.id} ${count}`), { id: row.id, count }) as never,
    },
    now: () => (clock += 1),
  })
  return { mirrors, calls }
}

describe('RFC-512 ④ 托管：远端读取、登记与刷新', () => {
  test('refs / files 拆出远端地址后在远端读；地址拆不开是 409，带脱敏地址，不碰远端', async () => {
    const ok = remoteFixture()
    expect(await ok.mirrors.refs('repo-1')).toEqual(refsOf(URL))
    expect(await ok.mirrors.files('repo-1')).toEqual(refsOf(URL))
    expect(ok.calls).toEqual([
      'find repo-1',
      'unseal repo-1',
      `remote.refs ${URL}`,
      'find repo-1',
      'unseal repo-1',
      `remote.files ${URL}`,
    ])
    expect(ok.mirrors.local).toBeUndefined()
    const sealed = remoteFixture({ unsealed: null })
    const error = await caught(() => sealed.mirrors.refs('repo-1'))
    expect(error).toBeInstanceOf(DomainError)
    expect(fields(error)).toEqual({
      code: 'repo-url-unavailable',
      status: 409,
      message:
        "cached repo 'repo-1' has no readable URL (sealed with a different secret.key?), so its remote cannot be read",
      details: { url: 'https://example.com/acme/widget.git' },
    })
    expect(sealed.calls).toEqual(['find repo-1', 'unseal repo-1'])
    const missing = remoteFixture()
    expect(await caught(() => missing.mirrors.files('repo-9'))).toBeInstanceOf(NotFoundError)
  })

  test('登记：地址不合法是 422、不核验；合法地址先核验、再查旧行、记身份行、记核验结果并作废切面缓存', async () => {
    const invalid = remoteFixture()
    const error = await caught(() => remoteOf(invalid.mirrors).register(''))
    expect(error).toBeInstanceOf(ValidationError)
    expect(fields(error)).toEqual({
      code: 'repo-url-invalid',
      status: 422,
      message: 'unsupported or malformed Git URL',
      details: undefined,
    })
    expect(invalid.calls).toEqual([])
    const hash = gitUrlCacheKeyWith(parseGitUrl(URL)!, sha1Hex).hash
    const fresh = remoteFixture()
    expect(await remoteOf(fresh.mirrors).register(URL)).toEqual({
      cachedRepoId: 'repo-7',
      created: true,
    })
    expect(fresh.calls).toEqual([
      `verify ${URL}`,
      `findByHash ${hash}`,
      `identity ${URL}`,
      'update repo-7 {"defaultBranch":"main","lastFetchedAt":1001}',
      'invalidate',
    ])
    const again = remoteFixture({ existing: true })
    expect(await remoteOf(again.mirrors).register(URL)).toEqual({
      cachedRepoId: 'repo-7',
      created: false,
    })
  })

  test('刷新：再核验一次、记结果、重读并投影；子模块字段缺省为通过、无错误、无子模块', async () => {
    const plain = remoteFixture()
    // The projection is the recording stand-in's `{ id, count }`, not a wire row.
    const refreshed: unknown = await remoteOf(plain.mirrors).refresh('repo-1')
    expect(refreshed).toEqual({
      item: { id: 'repo-1', count: 3 },
      fetchOk: true,
      fetchError: null,
      submoduleSyncOk: true,
      submoduleSyncError: null,
      hasSubmodules: false,
    })
    expect(plain.calls).toEqual([
      'find repo-1',
      'unseal repo-1',
      `verify ${URL}`,
      'update repo-1 {"defaultBranch":"main","lastFetchedAt":1001}',
      'invalidate',
      'find repo-1',
      'count repo-1',
      'project repo-1 3',
    ])
    const recorded = remoteFixture({
      row: {
        hasSubmodules: true,
        lastSubmoduleSyncOk: false,
        lastSubmoduleSyncError: 'sub failed',
      },
    })
    expect(await remoteOf(recorded.mirrors).refresh('repo-1')).toMatchObject({
      submoduleSyncOk: false,
      submoduleSyncError: 'sub failed',
      hasSubmodules: true,
    })
    expect(await caught(() => remoteOf(recorded.mirrors).refresh('repo-9'))).toBeInstanceOf(
      NotFoundError,
    )
  })
})
