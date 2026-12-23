import { existsSync, readFileSync, mkdtempSync, writeFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { prepareCompressedSchemaHistory, renderGenerated } from '../../../scripts/build-binary'
import { persistenceHead, persistencePostgresqlCatalogs } from '@/bootstrap/persistenceHead'
import { resolve } from 'node:path'

import { describe, expect, test } from 'bun:test'

const repoRoot = resolve(import.meta.dir, '..', '..', '..')
const backend = join(repoRoot, 'packages/backend/src')
const generatedModule = join(backend, 'platform/embedded/embeddedFiles.generated.ts')

describe('binary build virtual embed isolation', () => {
  test('injects the generated module in memory without mutating the watched dev source', () => {
    const source = readFileSync(resolve(repoRoot, 'scripts', 'build-binary.ts'), 'utf8')

    expect(source).toContain('files: { [generatedPath]: input.generatedContents }')
    expect(source).toContain('buildManagedProcessLauncherSource()')
    expect(source).toContain('buildGitCredentialHelperSource()')
    expect(source).toContain(
      'const generated = renderGenerated(managedProcessLauncherSource, gitCredentialHelperSource, {',
    )
    expect(source).toContain('prepareCompressedSchemaHistory')
    expect(source).toContain("'postgresql-migrations'")
    expect(source).toContain('POSTGRESQL_MIGRATION_FILES')
    expect(source).toContain('SCHEMA_HISTORY_FILES')
    expect(source).toContain('SQLITE_MIGRATION_BUNDLE_DIGEST')
    expect(source).toContain('POSTGRESQL_MIGRATION_BUNDLE_DIGEST')
    expect(source).not.toMatch(/writeFileSync\s*\(\s*generatedPath/)
  })

  // RFC-734: `platform/` names no module, with one named exception. The generated table takes files of several owners by
  // path (`with { type: 'file' }`), never their code; under `modules/` those are the OpenCode plugin scripts and nothing else.
  test('every embedded file is a path import that resolves from the folder of the generated module', () => {
    const { contents, counts } = renderGenerated('', '')
    const files = contents
      .split('\n')
      .filter((line) => line.startsWith('import '))
      .map((line) => {
        const target = /^import \w+ from '([^']+)' with \{ type: 'file' \}$/.exec(line)?.[1]
        expect(target, line).toBeDefined()
        return resolve(dirname(generatedModule), target!)
      })
    expect(files.length).toBe(Object.values(counts).reduce((sum, count) => sum + count, 0))
    expect(files.filter((file) => !existsSync(file))).toEqual([])
    expect(
      files
        .map((file) => relative(backend, file).replaceAll('\\', '/'))
        .filter((file) => !file.startsWith('../')),
    ).toEqual([
      'modules/runtime-management/infrastructure/drivers/opencode/plugin/aw-inventory-dump.mjs',
    ])
  })
})

// RFC-395 A-3: compile a small consumer with the production asset map. Running it
// outside the checkout proves neither frozen history nor the live head needs disk fallbacks.
test('standalone bundle contains both frozen histories and the epoch-2 embedded head (gzip-compressed)', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'a3-binary-history-'))
  const gzDir = join(directory, 'schema-history-gz')
  try {
    const compressed = prepareCompressedSchemaHistory(gzDir)
    expect(compressed.compressedBytes).toBeLessThan(compressed.rawBytes / 5)
    const generated = renderGenerated('', '', { compressedSchemaHistoryDir: gzDir })
    expect(generated.counts.migrationCount).toBeGreaterThan(0)
    expect(generated.counts.postgresqlMigrationCount).toBeGreaterThan(0)
    expect(generated.counts.schemaHistoryCount).toBeGreaterThanOrEqual(4)

    const entry = join(directory, 'history.ts')
    writeFileSync(
      entry,
      `
      import { readFileSync } from 'node:fs'
      import { persistenceHead, persistencePostgresqlCatalogs } from ${JSON.stringify(join(backend, 'bootstrap/persistenceHead.ts'))}
      import { MIGRATION_FILES, POSTGRESQL_MIGRATION_FILES, SCHEMA_HISTORY_FILES, SQLITE_MIGRATION_BUNDLE_DIGEST, IS_EMBEDDED } from ${JSON.stringify(generatedModule)}
      const count = (files) => Object.values(files).map((path) => readFileSync(path)).length
      console.log(JSON.stringify({ embedded: IS_EMBEDDED, digest: persistenceHead().contract.contract.digest,
        sqliteDigest: SQLITE_MIGRATION_BUNDLE_DIGEST.startsWith('sha256:'),
        catalogs: persistencePostgresqlCatalogs().map((catalog) => [catalog.version, catalog.postgresqlMajor]), sqlite: count(MIGRATION_FILES), postgresql: count(POSTGRESQL_MIGRATION_FILES), history: count(SCHEMA_HISTORY_FILES) }))
    `,
    )
    const outfile = join(directory, process.platform === 'win32' ? 'history.exe' : 'history')
    const build = await Bun.build({
      entrypoints: [entry],
      target: 'bun',
      compile: { outfile },
      files: { [generatedModule]: generated.contents },
    })
    expect(build.logs.filter((log) => log.level === 'error')).toEqual([])
    expect(build.success).toBe(true)
    expect(statSync(outfile).size).toBeLessThan(180 * 1024 * 1024)
    const child = Bun.spawn([outfile], { cwd: directory, stdout: 'pipe', stderr: 'pipe' })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(stderr).toBe('')
    expect(code).toBe(0)
    expect(JSON.parse(stdout)).toEqual({
      embedded: true,
      digest: persistenceHead().contract.contract.digest,
      sqliteDigest: true,
      catalogs: persistencePostgresqlCatalogs().map((catalog) => [
        catalog.version,
        catalog.postgresqlMajor,
      ]),
      sqlite: generated.counts.migrationCount,
      postgresql: generated.counts.postgresqlMigrationCount,
      history: generated.counts.schemaHistoryCount,
    })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}, 120_000)
