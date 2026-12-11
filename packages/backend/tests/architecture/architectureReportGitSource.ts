// RFC-691 T1b-1: Git CLI shell extracted from architectureReport.ts so pure AST/report
// analyzers stay free of `node:child_process` and eligible for shared backend batch pools.
import { spawnSync } from 'node:child_process'
import { readCommittedArchitectureSource } from '../../../../scripts/lib/committed-architecture-source'
import type { ArchitectureSource } from './architectureReport'
import { sourceUnit } from './census'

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
  const paths = gitText(repoRoot, [
    'ls-tree',
    '-r',
    '-z',
    '--name-only',
    base.sourceSha,
    '--',
    'packages/backend/src',
    'packages/system-mocks',
    'architecture',
    'scripts/build-binary.ts',
  ])
    .split('\0')
    .filter(Boolean)
  const extras = paths.filter(
    (path) =>
      path === 'scripts/build-binary.ts' ||
      path === 'packages/system-mocks/package.json' ||
      /\.[cm]?jsx?$/.test(path) ||
      (path.startsWith('packages/system-mocks/src/') && /\.[cm]?tsx?$/.test(path)),
  )
  const texts = new Map<string, string>()
  // Batch-read supplemental blobs; this does not create a checkout or consult the working tree.
  if (extras.length > 0) {
    const result = spawnSync('git', ['cat-file', '--batch'], {
      cwd: repoRoot,
      input: extras.map((path) => `${base.sourceSha}:${path}\n`).join(''),
      maxBuffer: 64 * 1024 * 1024,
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
  return {
    sourceSha: base.sourceSha,
    sourceTime: gitText(repoRoot, ['show', '-s', '--format=%cI', base.sourceSha]).trim(),
    units: [
      ...base.units,
      ...extras
        .filter((path) => /\.[cm]?[jt]sx?$/.test(path) && path.includes('/src/'))
        .map((path) => sourceUnit(path, texts.get(path)!)),
    ].sort((a, b) => a.path.localeCompare(b.path)),
    architectureFiles: paths
      .filter((path) => path.startsWith('architecture/'))
      .map((path) => path.slice('architecture/'.length)),
    readText: (path) => texts.get(path) ?? base.readText(path),
  }
}
