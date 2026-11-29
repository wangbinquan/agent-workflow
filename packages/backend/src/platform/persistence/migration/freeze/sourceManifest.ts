import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { canonicalSchemaJson, digestSchemaContract } from '../../schema/canonical'
import { readPostgresqlMajor } from '../../schema/history/catalog'
import { postgresqlHistoryConnection } from '../../schema/history/connection'
import { loadFrozenEpoch1History, type FrozenEpoch1History } from '../epoch1/bundle'
import { releasedPostgresqlSources } from '../epoch1/releasedPostgresql'
import {
  compileEpoch1PostgresqlCatalog,
  loadSupportedSourceManifest,
  type Epoch1PostgresqlCatalog,
} from '../supportedSources'
import { openPostgresqlScratch } from './postgresqlDatabases'

export const OP_SOURCE_CATALOG_CACHE_ENV = 'AW_OP_SOURCE_CATALOG_CACHE_DIR'

const CATALOG_LOCK_POLL_MS = 100
const CATALOG_LOCK_STALE_MS = 180_000
const CATALOG_LOCK_TIMEOUT_MS = 180_000

export interface ReferenceCatalogs {
  readonly version: 1
  readonly chainDigest: string
  readonly postgresqlMajor: number
  readonly catalogs: readonly (Epoch1PostgresqlCatalog & { readonly planDigest: string })[]
}

const referenceCatalogMemoryCache = new Map<string, ReferenceCatalogs>()
const referenceCatalogSerializedCache = new WeakMap<ReferenceCatalogs, Buffer>()

export function computeOperationSourceChainDigest(history: FrozenEpoch1History): string {
  return digestSchemaContract({
    frozen: history.chainDigest,
    released: releasedPostgresqlSources.map((source) => source.plan.digest),
  })
}

export function parseAndVerifyReferenceCatalogs(
  bytes: Uint8Array,
  chainDigest: string,
  major: number,
  versions: readonly { readonly plan: { readonly digest: string } }[],
): ReferenceCatalogs | null {
  try {
    const stored = JSON.parse(Buffer.from(bytes).toString('utf8')) as {
      payload?: ReferenceCatalogs
      digest?: string
    } | null
    const payload = stored?.payload
    if (
      !stored ||
      !payload ||
      typeof payload !== 'object' ||
      stored.digest !== digestSchemaContract(payload) ||
      payload.version !== 1 ||
      payload.chainDigest !== chainDigest ||
      payload.postgresqlMajor !== major ||
      !Array.isArray(payload.catalogs) ||
      payload.catalogs.length !== versions.length ||
      payload.catalogs.some(
        (entry, index) =>
          !entry ||
          entry.postgresqlMajor !== major ||
          entry.planDigest !== versions[index]!.plan.digest,
      )
    )
      return null
    return payload
  } catch {
    return null
  }
}

export function serializeReferenceCatalogs(payload: ReferenceCatalogs): Buffer {
  const existing = referenceCatalogSerializedCache.get(payload)
  if (existing) return existing
  const serialized = Buffer.from(
    canonicalSchemaJson({ payload, digest: digestSchemaContract(payload) }),
  )
  referenceCatalogSerializedCache.set(payload, serialized)
  return serialized
}

/**
 * RFC-632: Resolve the pure-JSON self-verifying catalog cache file path.
 * Precedence:
 * 1. `AW_OP_SOURCE_CATALOG_CACHE_DIR` (if set and non-empty: must be absolute, else null fail-closed);
 * 2. Fallback to `${AW_TEST_FIXTURE_CACHE_DIR}/op-source-catalogs` (if set and absolute).
 */
export function resolveOpSourceCatalogCacheFile(
  chainDigest: string,
  major: number,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const fileName = `${chainDigest.replace(/^sha256:/, '')}-pg${major}.json`
  const explicitDir = env[OP_SOURCE_CATALOG_CACHE_ENV]?.trim()
  if (explicitDir !== undefined && explicitDir.length > 0) {
    if (!isAbsolute(explicitDir)) return null
    return join(explicitDir, fileName)
  }
  const fallbackRoot = env.AW_TEST_FIXTURE_CACHE_DIR?.trim()
  if (!fallbackRoot || !isAbsolute(fallbackRoot)) return null
  return join(fallbackRoot, 'op-source-catalogs', fileName)
}

export function readFixtureCacheReferenceCatalogs(
  cacheFile: string,
  chainDigest: string,
  major: number,
  versions: readonly { readonly plan: { readonly digest: string } }[],
): ReferenceCatalogs | null {
  try {
    const bytes = readFileSync(cacheFile)
    return parseAndVerifyReferenceCatalogs(bytes, chainDigest, major, versions)
  } catch {
    return null
  }
}

export function writeFixtureCacheReferenceCatalogs(cacheFile: string, bytes: Buffer): void {
  const tmpPath = `${cacheFile}.${process.pid}.${randomUUID()}.tmp`
  try {
    mkdirSync(dirname(cacheFile), { recursive: true })
    writeFileSync(tmpPath, bytes)
    renameSync(tmpPath, cacheFile)
  } catch {
    // Best-effort cache write; ignore races or unwritable paths.
  } finally {
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      // ignore cleanup error
    }
  }
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason)
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * RFC-632: Cross-process `mkdir` build lock preventing K=3 parallel workers from
 * cold-compiling all 39 PostgreSQL catalogs simultaneously on an empty cache.
 */
export async function withOpSourceCatalogBuildLock<T>(
  cacheFile: string,
  tryRead: () => T | null,
  compileAndPersist: () => Promise<T>,
  options: {
    readonly pollMs?: number
    readonly timeoutMs?: number
    readonly staleMs?: number
    readonly signal?: AbortSignal
  } = {},
): Promise<T> {
  options.signal?.throwIfAborted()
  const initial = tryRead()
  if (initial !== null) return initial

  const lockDir = `${cacheFile}.lock`
  const pollMs = options.pollMs ?? CATALOG_LOCK_POLL_MS
  const staleMs = options.staleMs ?? CATALOG_LOCK_STALE_MS
  const deadline = Date.now() + (options.timeoutMs ?? CATALOG_LOCK_TIMEOUT_MS)

  try {
    mkdirSync(dirname(cacheFile), { recursive: true })
  } catch {
    options.signal?.throwIfAborted()
    return compileAndPersist()
  }

  let acquired = false
  while (Date.now() < deadline) {
    options.signal?.throwIfAborted()
    try {
      mkdirSync(lockDir)
      acquired = true
      break
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code !== 'EEXIST') break
      const waited = tryRead()
      if (waited !== null) return waited
      try {
        const ageMs = Date.now() - statSync(lockDir).mtimeMs
        if (ageMs > staleMs) {
          rmSync(lockDir, { recursive: true, force: true })
          continue
        }
      } catch {
        // Lock removed concurrently; retry immediately.
        continue
      }
      const remainingMs = deadline - Date.now()
      if (remainingMs <= 0) break
      await waitWithSignal(Math.min(pollMs, remainingMs), options.signal)
    }
  }

  options.signal?.throwIfAborted()
  if (!acquired) {
    const raced = tryRead()
    if (raced !== null) return raced
    return compileAndPersist()
  }

  try {
    const rechecked = tryRead()
    if (rechecked !== null) return rechecked
    return await compileAndPersist()
  } finally {
    try {
      rmSync(lockDir, { recursive: true, force: true })
    } catch {
      // ignore unlock error
    }
  }
}

/** Compile before the operation fills its scratch. The operation's durable artifact
 * store keeps these reference catalogs available to later CLI invocations and Jobs. */
export async function loadOperationSourceManifest(
  input: Omit<Parameters<typeof openPostgresqlScratch>[0], 'requireEmpty'> & {
    readonly cache: {
      read(name: string): Promise<Uint8Array | null>
      writeOnce(name: string, bytes: Uint8Array): Promise<unknown>
    }
    /** Optional Layer A in-process memo override; pass `null` to bypass Layer A in tests. */
    readonly memoryCache?: Map<string, ReferenceCatalogs> | null
  },
) {
  const { runtime, cache } = input
  const memoryCache =
    input.memoryCache === undefined ? referenceCatalogMemoryCache : input.memoryCache
  try {
    const history = await loadFrozenEpoch1History()
    const versions = [...history.postgresql.versions, ...releasedPostgresqlSources]
    const chainDigest = computeOperationSourceChainDigest(history)
    const major = await readPostgresqlMajor(postgresqlHistoryConnection(runtime.providerPool()))
    const name = `source-catalogs/${chainDigest.replace('sha256:', '')}-pg${major}.json`
    const bytes = await cache.read(name)
    let payload: ReferenceCatalogs
    if (bytes) {
      const verified = parseAndVerifyReferenceCatalogs(bytes, chainDigest, major, versions)
      if (!verified)
        throw new Error(
          'epoch-1 reference catalog cache differs from frozen history or server major',
        )
      payload = verified
    } else {
      await openPostgresqlScratch({ ...input, requireEmpty: true })
      const memoryKey = `${chainDigest}:pg${major}`
      const fixtureCacheFile = resolveOpSourceCatalogCacheFile(chainDigest, major)
      const fromMemory = memoryCache?.get(memoryKey)
      if (fromMemory) {
        payload = fromMemory
      } else {
        const compileAll = async (): Promise<ReferenceCatalogs> => {
          const connection = await runtime.providerPool().reserve()
          const catalogs: ReferenceCatalogs['catalogs'][number][] = []
          try {
            for (const version of versions)
              catalogs.push({
                ...(await compileEpoch1PostgresqlCatalog(connection, version)),
                planDigest: version.plan.digest,
              })
          } finally {
            connection.release()
          }
          const built: ReferenceCatalogs = {
            version: 1,
            chainDigest,
            postgresqlMajor: major,
            catalogs,
          }
          if (fixtureCacheFile) {
            writeFixtureCacheReferenceCatalogs(fixtureCacheFile, serializeReferenceCatalogs(built))
          }
          return built
        }

        if (fixtureCacheFile) {
          payload = await withOpSourceCatalogBuildLock(
            fixtureCacheFile,
            () => readFixtureCacheReferenceCatalogs(fixtureCacheFile, chainDigest, major, versions),
            compileAll,
          )
        } else {
          payload = await compileAll()
        }
        memoryCache?.set(memoryKey, payload)
      }
      await cache.writeOnce(name, serializeReferenceCatalogs(payload))
    }
    return await loadSupportedSourceManifest({
      async postgresqlCatalog(version) {
        const catalog = payload.catalogs.find((entry) => entry.planDigest === version.plan.digest)
        if (!catalog) throw new Error('epoch-1 reference catalog missing')
        return catalog
      },
    })
  } finally {
    await runtime.close()
  }
}
