import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { canonicalSchemaJson, digestSchemaContract } from '../../schema/canonical'
import { readPostgresqlMajor } from '../../schema/history/catalog'
import { postgresqlHistoryConnection } from '../../schema/history/connection'
import { loadFrozenEpoch1History } from '../epoch1/bundle'
import { releasedPostgresqlSources } from '../epoch1/releasedPostgresql'
import {
  compileEpoch1PostgresqlCatalog,
  loadSupportedSourceManifest,
  type Epoch1PostgresqlCatalog,
} from '../supportedSources'
import { openPostgresqlScratch } from './postgresqlDatabases'

export interface ReferenceCatalogs {
  readonly version: 1
  readonly chainDigest: string
  readonly postgresqlMajor: number
  readonly catalogs: readonly (Epoch1PostgresqlCatalog & { readonly planDigest: string })[]
}

const referenceCatalogMemoryCache = new Map<string, ReferenceCatalogs>()
const referenceCatalogSerializedCache = new WeakMap<ReferenceCatalogs, Buffer>()

function parseAndVerifyReferenceCatalogs(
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

function serializeReferenceCatalogs(payload: ReferenceCatalogs): Buffer {
  const existing = referenceCatalogSerializedCache.get(payload)
  if (existing) return existing
  const serialized = Buffer.from(
    canonicalSchemaJson({ payload, digest: digestSchemaContract(payload) }),
  )
  referenceCatalogSerializedCache.set(payload, serialized)
  return serialized
}

function resolveFixtureCacheFile(chainDigest: string, major: number): string | null {
  const rawDir = process.env.AW_TEST_FIXTURE_CACHE_DIR?.trim()
  if (!rawDir || !isAbsolute(rawDir)) return null
  return join(
    rawDir,
    'op-source-catalogs',
    `${chainDigest.replace(/^sha256:/, '')}-pg${major}.json`,
  )
}

function readFixtureCacheReferenceCatalogs(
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

function writeFixtureCacheReferenceCatalogs(cacheFile: string, bytes: Buffer): void {
  const tmpPath = `${cacheFile}.${process.pid}.${randomUUID()}.tmp`
  try {
    mkdirSync(dirname(cacheFile), { recursive: true })
    writeFileSync(tmpPath, bytes)
    renameSync(tmpPath, cacheFile)
  } catch {
    // Best-effort job-local cache write; ignore races or unwritable paths.
  } finally {
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      // ignore cleanup error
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
    const chainDigest = digestSchemaContract({
      frozen: history.chainDigest,
      released: releasedPostgresqlSources.map((source) => source.plan.digest),
    })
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
      const fixtureCacheFile = resolveFixtureCacheFile(chainDigest, major)
      const fromMemory = memoryCache?.get(memoryKey)
      if (fromMemory) {
        payload = fromMemory
      } else {
        const fromDisk = fixtureCacheFile
          ? readFixtureCacheReferenceCatalogs(fixtureCacheFile, chainDigest, major, versions)
          : null
        if (fromDisk) {
          payload = fromDisk
          memoryCache?.set(memoryKey, payload)
        } else {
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
          payload = { version: 1, chainDigest, postgresqlMajor: major, catalogs }
          memoryCache?.set(memoryKey, payload)
          if (fixtureCacheFile) {
            writeFixtureCacheReferenceCatalogs(
              fixtureCacheFile,
              serializeReferenceCatalogs(payload),
            )
          }
        }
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
