import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { createSha256DigestBuilder } from '@/platform/contracts/hash'
import { canonicalSchemaJson, digestSchemaContract } from '../../schema/canonical'
import { readPostgresqlMajor } from '../../schema/history/catalog'
import { postgresqlHistoryConnection } from '../../schema/history/connection'
import { loadFrozenEpoch1History, type FrozenEpoch1History } from '../epoch1/bundle'
import { releasedPostgresqlSources } from '../epoch1/releasedPostgresql'
import {
  compileEpoch1PostgresqlCatalog,
  compileEpoch1PostgresqlCatalogSequence,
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

const PAYLOAD_PREFIX = Buffer.from('{\n  "digest": "')
const PAYLOAD_SEPARATOR = Buffer.from('",\n  "payload": ')
const ENVELOPE_SUFFIX = Buffer.from('\n}\n')
const NEWLINE_BYTE = 0x0a
const SPACE_BYTE = 0x20

/**
 * RFC-635 B5: Streaming 2-space unindent SHA-256 verification for canonical envelopes
 * emitted by `serializeReferenceCatalogs` (`canonicalSchemaJson({ payload, digest })`).
 * Returns `'sha256:<hex>'` when `bytes` is a valid 2-space canonical envelope whose
 * `"payload"` slice hashes cleanly, or `null` to trigger authoritative fallback to
 * `digestSchemaContract(payload)`.
 */
export function tryStreamingUnindentPayloadDigest(
  bytes: Uint8Array,
  expectedDigest: string,
): string | null {
  const buf = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (buf.length < PAYLOAD_PREFIX.length + expectedDigest.length + PAYLOAD_SEPARATOR.length + 6) {
    return null
  }
  if (!buf.subarray(0, PAYLOAD_PREFIX.length).equals(PAYLOAD_PREFIX)) return null
  const digestEnd = PAYLOAD_PREFIX.length + expectedDigest.length
  if (buf.subarray(PAYLOAD_PREFIX.length, digestEnd).toString('utf8') !== expectedDigest) {
    return null
  }
  if (!buf.subarray(digestEnd, digestEnd + PAYLOAD_SEPARATOR.length).equals(PAYLOAD_SEPARATOR)) {
    return null
  }
  if (!buf.subarray(buf.length - ENVELOPE_SUFFIX.length).equals(ENVELOPE_SUFFIX)) return null

  const payloadStart = digestEnd + PAYLOAD_SEPARATOR.length
  const payloadEnd = buf.length - ENVELOPE_SUFFIX.length
  if (payloadStart >= payloadEnd || buf[payloadStart] !== 0x7b /* '{' */) return null

  const hash = createSha256DigestBuilder()
  let cursor = payloadStart
  let isFirstLine = true
  while (cursor < payloadEnd) {
    const nl = buf.indexOf(NEWLINE_BYTE, cursor)
    const lineEnd = nl !== -1 && nl < payloadEnd ? nl : payloadEnd
    if (isFirstLine) {
      hash.update(buf.subarray(cursor, lineEnd))
      isFirstLine = false
    } else {
      if (lineEnd - cursor < 2 || buf[cursor] !== SPACE_BYTE || buf[cursor + 1] !== SPACE_BYTE) {
        return null
      }
      hash.update(buf.subarray(cursor + 2, lineEnd))
    }
    hash.update('\n')
    cursor = lineEnd + 1
  }
  return `sha256:${hash.digestHex()}`
}

export function parseAndVerifyReferenceCatalogs(
  bytes: Uint8Array,
  chainDigest: string,
  major: number,
  versions: readonly { readonly plan: { readonly digest: string } }[],
): ReferenceCatalogs | null {
  try {
    const buf = Buffer.isBuffer(bytes)
      ? bytes
      : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const stored = JSON.parse(buf.toString('utf8')) as {
      payload?: ReferenceCatalogs
      digest?: string
    } | null
    const payload = stored?.payload
    if (!stored || !payload || typeof payload !== 'object' || typeof stored.digest !== 'string') {
      return null
    }
    const streamingDigest = tryStreamingUnindentPayloadDigest(buf, stored.digest)
    const canonicalFastHit = streamingDigest !== null && streamingDigest === stored.digest
    const digestMatches = canonicalFastHit || stored.digest === digestSchemaContract(payload)
    if (
      !digestMatches ||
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
    if (canonicalFastHit) {
      referenceCatalogSerializedCache.set(payload, Buffer.from(buf))
    }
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

export interface FixtureReferenceCatalogCacheEntry {
  readonly bytes: Buffer
  readonly catalogs: ReferenceCatalogs
}

export function readFixtureCacheReferenceCatalogs(
  cacheFile: string,
  chainDigest: string,
  major: number,
  versions: readonly { readonly plan: { readonly digest: string } }[],
  memoryCache?: Map<string, FixtureReferenceCatalogCacheEntry>,
): ReferenceCatalogs | null {
  try {
    const bytes = readFileSync(cacheFile)
    const key =
      memoryCache !== undefined
        ? `${chainDigest}|${major}|${versions.map((v) => v.plan.digest).join(',')}`
        : ''
    const cached = memoryCache?.get(key)
    if (cached && cached.bytes.equals(bytes)) {
      return cached.catalogs
    }
    const parsed = parseAndVerifyReferenceCatalogs(bytes, chainDigest, major, versions)
    if (parsed && memoryCache !== undefined) {
      memoryCache.set(key, { bytes, catalogs: parsed })
    }
    return parsed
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
    const memoryKey = `${chainDigest}:pg${major}`
    const name = `source-catalogs/${chainDigest.replace('sha256:', '')}-pg${major}.json`
    const bytes = await cache.read(name)
    let payload: ReferenceCatalogs
    if (bytes) {
      // RFC-690 P1-10: When Layer A already verified this (chainDigest, major) catalog and
      // holds its canonical serialized Buffer, exact byte equality proves integrity without
      // repeating a 37 MiB JSON.parse & object graph allocation. Any 1-byte difference or
      // cache miss falls through to full parse + verification.
      const cachedPayload = memoryCache?.get(memoryKey)
      const expectedBuf = cachedPayload
        ? referenceCatalogSerializedCache.get(cachedPayload)
        : undefined
      const bytesBuf = Buffer.isBuffer(bytes)
        ? bytes
        : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      if (
        cachedPayload &&
        expectedBuf &&
        expectedBuf.byteLength === bytesBuf.byteLength &&
        expectedBuf.equals(bytesBuf)
      ) {
        payload = cachedPayload
      } else {
        const verified = parseAndVerifyReferenceCatalogs(bytes, chainDigest, major, versions)
        if (!verified)
          throw new Error(
            'epoch-1 reference catalog cache differs from frozen history or server major',
          )
        memoryCache?.set(memoryKey, verified)
        payload = verified
      }
    } else {
      await openPostgresqlScratch({ ...input, requireEmpty: true })
      const fixtureCacheFile = resolveOpSourceCatalogCacheFile(chainDigest, major)
      const fromMemory = memoryCache?.get(memoryKey)
      if (fromMemory) {
        payload = fromMemory
      } else {
        const compileAll = async (): Promise<ReferenceCatalogs> => {
          const connection = await runtime.providerPool().reserve()
          const catalogs: ReferenceCatalogs['catalogs'][number][] = []
          try {
            // RFC-705 T2a: compile the linear frozen PG history incrementally inside one
            // rolled-back transaction (~13x fewer DDL statements), then compile independent
            // released sources separately.
            catalogs.push(
              ...(await compileEpoch1PostgresqlCatalogSequence(connection, history.postgresql)),
            )
            for (const version of releasedPostgresqlSources)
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
