// RFC-691 T1b-1: Git CLI shell extracted from architectureReport.ts so pure AST/report
// analyzers stay free of `node:child_process` and eligible for shared backend batch pools.
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { readCommittedArchitectureSource } from '../../../../scripts/lib/committed-architecture-source'
import type { ArchitectureSource } from './architectureReport'
import { sourceUnit, type SourceUnit } from './census'

type CachedReportSource = ArchitectureSource

const PRODUCT = /^packages\/(?:backend|system-mocks)\/src\//
/** RFC-735: what reads backend exports besides the product, and the backend's own tests. */
const READER = /^(?:scripts|e2e|packages\/system-mocks|packages\/backend\/scripts)\/.*\.tsx?$/
const TEST_FILE = /^packages\/backend\/tests\/.*\.tsx?$/

const reportSourceByShaCache = new Map<string, CachedReportSource>()

function gitText(repoRoot: string, args: string[]): string {
  const result = spawnSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.status !== 0) throw new Error(`architecture Git read failed: ${result.stderr.trim()}`)
  return result.stdout
}

export function readReportSource(repoRoot: string, ref = 'HEAD'): ArchitectureSource {
  const base = readCommittedArchitectureSource(repoRoot, ref)
  const cacheKey = /^[0-9a-f]{40}$/i.test(base.sourceSha)
    ? `${resolve(repoRoot)}\0${base.sourceSha}`
    : null
  if (cacheKey !== null) {
    const cached = reportSourceByShaCache.get(cacheKey)
    if (cached !== undefined) {
      return {
        ...cached,
        units: [...cached.units],
        architectureFiles: [...cached.architectureFiles],
      }
    }
  }
  const paths = gitText(repoRoot, [
    'ls-tree',
    '-r',
    '-z',
    '--name-only',
    base.sourceSha,
    '--',
    'packages/backend/src',
    'packages/backend/scripts',
    'packages/backend/tests',
    'packages/system-mocks',
    'architecture',
    'scripts',
    'e2e',
  ])
    .split('\0')
    .filter(Boolean)
  const extras = paths.filter(
    (path) =>
      path === 'packages/system-mocks/package.json' ||
      (PRODUCT.test(path) && /\.[cm]?jsx?$/.test(path)) ||
      READER.test(path) ||
      TEST_FILE.test(path),
  )
  const texts = new Map<string, string>()
  // Batch-read supplemental blobs; this does not create a checkout or consult the working tree.
  if (extras.length > 0) {
    const result = spawnSync('git', ['cat-file', '--batch'], {
      cwd: repoRoot,
      input: extras.map((path) => `${base.sourceSha}:${path}\n`).join(''),
      maxBuffer: 256 * 1024 * 1024,
    })
    if (result.status !== 0) throw new Error('architecture supplemental object read failed')
    let offset = 0
    for (const path of extras) {
      const newline = result.stdout.indexOf(10, offset)
      const header = result.stdout.subarray(offset, newline).toString('utf8')
      const [, kind, sizeText] = header.split(' '),
        size = Number(sizeText)
      if (
        newline < 0 ||
        kind !== 'blob' ||
        !Number.isSafeInteger(size) ||
        offset + size >= result.stdout.length
      )
        throw new Error(`invalid architecture object: ${path}`)
      offset = newline + 1
      texts.set(path, result.stdout.subarray(offset, offset + size).toString('utf8'))
      offset += size + 1
    }
  }
  const entry: CachedReportSource = {
    sourceSha: base.sourceSha,
    sourceTime: gitText(repoRoot, ['show', '-s', '--format=%cI', base.sourceSha]).trim(),
    units: [
      ...base.units,
      ...extras
        .filter((path) => PRODUCT.test(path))
        .map((path) => sourceUnit(path, texts.get(path)!)),
    ].sort((a, b) => a.path.localeCompare(b.path)),
    readers: extras
      .filter((path) => READER.test(path))
      .map((path) => sourceUnit(path, texts.get(path)!)),
    testFiles: extras
      .filter((path) => TEST_FILE.test(path))
      .map((path) => ({ path, text: texts.get(path)! })),
    architectureFiles: paths
      .filter((path) => path.startsWith('architecture/'))
      .map((path) => path.slice('architecture/'.length)),
    readText: (path) => texts.get(path) ?? base.readText(path),
  }
  if (cacheKey !== null) reportSourceByShaCache.set(cacheKey, entry)
  return { ...entry, units: [...entry.units], architectureFiles: [...entry.architectureFiles] }
}
