// The structures of the released SQLite databases, as this release packages them. Reading them replays every released
// migration, so an assembly reads them once (RFC-705 T2a).
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { deserialize as jscDeserialize, serialize as jscSerialize } from 'bun:jsc'
import { sha256Hex } from '@/platform/contracts/hash'
import { loadFrozenEpoch1History } from '../epoch1/bundle'
import { frozenEpoch1Contract } from '../epoch1/contract'
import { loadSupportedSourceManifest, type SupportedSourceManifest } from '../supportedSources'

const SQLITE_MANIFEST_CACHE_MAGIC = Buffer.from('AWSM\x01', 'binary')
const SQLITE_MANIFEST_CACHE_HEADER_BYTES = SQLITE_MANIFEST_CACHE_MAGIC.length + 64

/**
 * RFC-704 T1b: test-only opt-in disk cache for the pure-SQLite supported-source
 * manifest (active only when `AW_TEST_FIXTURE_CACHE_DIR` is an absolute path).
 * Always verifies all 345 frozen epoch-1 migration files before accepting a hit
 * and verifies SHA-256 over the `bun:jsc` serialized payload, failing closed to
 * a fresh `loadSupportedSourceManifest()` on any mismatch or corruption.
 */
export async function loadSqliteSourceManifestWithOptionalTestCache(
  env: Readonly<Record<string, string | undefined>>,
): Promise<SupportedSourceManifest> {
  const cacheRoot = env.AW_TEST_FIXTURE_CACHE_DIR
  if (!cacheRoot || !isAbsolute(cacheRoot)) return await loadSupportedSourceManifest()
  // Always verify all 345 frozen epoch-1 migration files first (zero PG replay).
  const history = await loadFrozenEpoch1History({ includePostgresql: false })
  const key = sha256Hex(
    JSON.stringify({
      v: 1,
      bun: Bun.version,
      rev: Bun.revision,
      chainDigest: history.chainDigest,
      headDigest: frozenEpoch1Contract.digest,
      sqliteCount: history.sqlite.length,
    }),
  )
  const cacheDir = join(cacheRoot, 'sqlite-source-manifest')
  const cachePath = join(cacheDir, `${key}.jscbin`)
  try {
    if (existsSync(cachePath)) {
      const raw = readFileSync(cachePath)
      if (
        raw.length > SQLITE_MANIFEST_CACHE_HEADER_BYTES &&
        raw.subarray(0, SQLITE_MANIFEST_CACHE_MAGIC.length).equals(SQLITE_MANIFEST_CACHE_MAGIC)
      ) {
        const expectedDigest = raw
          .subarray(SQLITE_MANIFEST_CACHE_MAGIC.length, SQLITE_MANIFEST_CACHE_HEADER_BYTES)
          .toString('utf8')
        const payload = raw.subarray(SQLITE_MANIFEST_CACHE_HEADER_BYTES)
        if (sha256Hex(payload) === expectedDigest) {
          const parsed = jscDeserialize(payload) as SupportedSourceManifest
          if (
            parsed &&
            parsed.headDigest === frozenEpoch1Contract.digest &&
            Array.isArray(parsed.sources) &&
            parsed.sources.length > 0
          ) {
            return parsed
          }
        }
      }
    }
  } catch {
    // Fail-closed: rebuild fresh below.
  }
  const manifest = await loadSupportedSourceManifest()
  try {
    mkdirSync(cacheDir, { recursive: true })
    const payload = Buffer.from(jscSerialize(manifest))
    const digestBuf = Buffer.from(sha256Hex(payload), 'utf8')
    const tmpPath = `${cachePath}.${process.pid}.${crypto.randomUUID()}.tmp`
    try {
      writeFileSync(tmpPath, Buffer.concat([SQLITE_MANIFEST_CACHE_MAGIC, digestBuf, payload]))
      renameSync(tmpPath, cachePath)
    } catch {
      if (existsSync(tmpPath)) {
        try {
          unlinkSync(tmpPath)
        } catch {
          // ignore cleanup failure
        }
      }
    }
  } catch {
    // Best-effort cache write only; never fail admission.
  }
  return manifest
}

/** One reading for everybody who asks; a reading that failed is tried again by the next one. */
export function readSourceManifestOnce(
  load: () => Promise<SupportedSourceManifest>,
): () => Promise<SupportedSourceManifest> {
  let manifest: Promise<SupportedSourceManifest> | undefined
  return () =>
    (manifest ??= load().catch((error: unknown) => {
      manifest = undefined
      throw error
    }))
}

/** The packaged structures, read once per assembly. */
export function createPackagedSourceManifest(): () => Promise<SupportedSourceManifest> {
  return readSourceManifestOnce(() => loadSupportedSourceManifest())
}

/** The same for an installation on this machine, whose tests may keep the result on disk. */
export function createInstallationSourceManifest(
  env: Readonly<Record<string, string | undefined>>,
): () => Promise<SupportedSourceManifest> {
  return readSourceManifestOnce(() => loadSqliteSourceManifestWithOptionalTestCache(env))
}
