// RFC-716 (RFC-294 W9-E, second batch) — source guards of the backup publication (design §3 "守卫"):
//   1. one archive writer: the only `tarGz(` call in the backend is the publication's, into its staging directory (no
//      writer tars straight to a final `backups/*.tar.gz` any more — research M1);
//   2. every temporary name a backup / restore writer creates under the home carries its writer's pid (the sweep can
//      judge it), and the restore classification extract left `$TMPDIR` (`aw-restore-contract-*`) for `backups/`;
//   3. platform keeps no backup policy: retention, the pre-migration decision, the archive envelope's publication and the
//      raw / filesystem copies' final names left platform;
//   4. the legacy platform recovery adapter is gone;
//   5. the daemon's start sweeps before RFC-715's restore step; doctor and the corruption guidance read the catalog
//      (never a bare listing of `*.tar.gz`).
// Negative fixtures: each predicate is also run on a hand-written violating source text.
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

const SRC = join(import.meta.dir, '../../src')

function walk(directory: string, out: string[] = []): string[] {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name)
    if (statSync(path).isDirectory()) walk(path, out)
    else if (path.endsWith('.ts')) out.push(path)
  }
  return out
}

const files = walk(SRC)
  .map((path) => ({
    file: relative(SRC, path).split('\\').join('/'),
    text: readFileSync(path, 'utf8'),
  }))
  .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
const source = (file: string) => {
  const found = files.find((candidate) => candidate.file === file)
  if (found === undefined) throw new Error(`missing source ${file}`)
  return found.text
}
type Source = { readonly file: string; readonly text: string }

export function archiveWriters(sources: readonly Source[]): string[] {
  return sources
    .filter(
      (entry) => entry.file !== 'platform/persistence/archive.ts' && /\btarGz\(/.test(entry.text),
    )
    .map((entry) => entry.file)
}

/** Names a writer temporary under the home (inside a template literal). */
const TEMPORARY_NAME =
  /\.staging-|\.classify-|\.logical-inspect-|\.verify-|\.restore-|\.plan-|\.stage-validate-/

/** The code of a source with its comments removed (backticked names in comments are not temporaries). */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
}

/** Template literals (parsed, not pattern-matched) naming a writer temporary without the writer's pid. */
export function pidlessTemporaries(sources: readonly Source[]): string[] {
  const found: string[] = []
  for (const entry of sources) {
    // The literal is judged by its source text, so a file whose text has no such name has no such literal.
    if (!entry.text.includes('`') || !TEMPORARY_NAME.test(entry.text)) continue
    const unit = ts.createSourceFile(entry.file, entry.text, ts.ScriptTarget.Latest, true)
    const visit = (node: ts.Node): void => {
      if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
        const literal = node.getText(unit)
        if (TEMPORARY_NAME.test(literal) && !literal.includes('${process.pid}'))
          found.push(`${entry.file}: ${literal}`)
      }
      node.forEachChild(visit)
    }
    visit(unit)
  }
  return found
}

const PLATFORM_POLICY = [
  'pruneBackups',
  'maybePreMigrationBackup',
  'createPortableBackupArchive',
  'rawCopyDb',
  'snapshotFsStateForSafety',
  'backupOnMigration',
  'isRotatable',
]
export function platformBackupPolicy(sources: readonly Source[]): string[] {
  return sources
    .filter((entry) => entry.file.startsWith('platform/'))
    .flatMap((entry) =>
      PLATFORM_POLICY.filter((name) => new RegExp(`\\b${name}\\b`).test(code(entry.text))).map(
        (name) => `${entry.file}: ${name}`,
      ),
    )
}

/** The boot admission sweeps first, before RFC-715's restore step (one sweep call). */
export function sweepBeforeRestoreStep(text: string): boolean {
  const sweep = text.indexOf('effects.sweepBackupTemporaries?.()')
  const restore = text.indexOf('await effects.applyDueRestore()')
  return (
    sweep > -1 &&
    restore > -1 &&
    sweep < restore &&
    text.split('sweepBackupTemporaries?.(').length === 2
  )
}

describe('RFC-716 backup publication guards', () => {
  test('the scanned corpus is the whole backend source tree (an empty scan would be a false green)', () => {
    expect(files.length).toBeGreaterThanOrEqual(3000)
  })

  test('one archive writer: only the publication tars, into its staging directory', () => {
    expect(archiveWriters(files)).toEqual([
      'modules/system-operations/infrastructure/local/backupPublication.ts',
    ])
    expect(source('modules/system-operations/infrastructure/local/backupPublication.ts')).toContain(
      'await tarGz(root, partial)',
    )
    expect(
      archiveWriters([
        {
          file: 'platform/persistence/sqlite/rawDbSnapshot.ts',
          text: 'await tarGz(stagingDir, outPath)',
        },
      ]),
    ).toEqual(['platform/persistence/sqlite/rawDbSnapshot.ts'])
  })

  test('every writer temporary under the home carries its pid; the classification extract left $TMPDIR', () => {
    expect(pidlessTemporaries(files)).toEqual([])
    expect(
      files
        .filter((entry) => entry.text.includes('aw-restore-contract-'))
        .map((entry) => entry.file),
    ).toEqual([])
    expect(
      source('modules/system-operations/infrastructure/local/restoreArtifactClassification.ts'),
    ).toContain('`.classify-${process.pid}-${crypto.randomUUID()')
    expect(
      pidlessTemporaries([
        {
          file: 'modules/x.ts',
          text: 'const dir = join(appHome, `.logical-inspect-${operationId}-${crypto.randomUUID()}`)',
        },
      ]),
    ).toEqual(['modules/x.ts: `.logical-inspect-${operationId}-${crypto.randomUUID()}`'])
    // A name that carries the pid does not excuse another one in the same file, however far down both stand.
    expect(
      pidlessTemporaries([
        {
          file: 'modules/x.ts',
          text: [
            ...Array.from({ length: 2_000 }, (_unused, index) => `const filler${index} = ${index}`),
            'const good = join(appHome, `.staging-${process.pid}-${crypto.randomUUID()}`)',
            'const bad = join(appHome, `.verify-${crypto.randomUUID()}`)',
          ].join('\n'),
        },
      ]),
    ).toEqual(['modules/x.ts: `.verify-${crypto.randomUUID()}`'])
  })

  test('platform keeps no backup policy (retention, pre-migration decision, final names of copies)', () => {
    expect(platformBackupPolicy(files)).toEqual([])
    expect(
      platformBackupPolicy([
        {
          file: 'platform/background/providerBackupScheduler.ts',
          text: 'export function pruneBackups() {}',
        },
      ]),
    ).toEqual(['platform/background/providerBackupScheduler.ts: pruneBackups'])
  })

  test('the legacy platform recovery adapter is gone', () => {
    expect(
      existsSync(
        join(SRC, 'modules/system-operations/infrastructure/legacyPlatformRecoveryAdapter.ts'),
      ),
    ).toBe(false)
    expect(
      files
        .filter((entry) => entry.text.includes('legacyPlatformRecoveryAdapter'))
        .map((e) => e.file),
    ).toEqual([])
  })

  test('the daemon start sweeps before the restore step; doctor and the guidance read the catalog', () => {
    expect(
      sweepBeforeRestoreStep(source('modules/system-operations/application/epochBootAdmission.ts')),
    ).toBe(true)
    expect(
      sweepBeforeRestoreStep('await effects.applyDueRestore()\neffects.sweepBackupTemporaries?.()'),
    ).toBe(false)
    expect(source('modules/system-operations/composition/daemonDatabaseInstallation.ts')).toContain(
      'sweepBackupTemporaries: () => sweepBackupTemporariesAtStart(input.appHome)',
    )
    expect(
      source('modules/system-operations/infrastructure/local/localBackupOperations.ts'),
    ).toContain('.sweep({ underDaemonLock: true })')
    for (const file of [
      'modules/system-operations/infrastructure/local/databaseCorruptionGuidance.ts',
      'modules/system-operations/infrastructure/local/doctorDiagnostics.ts',
    ]) {
      const text = source(file)
      expect(text).not.toMatch(/readdirSync\(Paths\.backupsDir\)/)
    }
    // That the guidance for a damaged database names the catalog's candidates: rfc716-backup-readers.
    expect(source('modules/system-operations/infrastructure/local/doctorDiagnostics.ts')).toContain(
      'describeLocalBackups(Paths.root)',
    )
  })
})
