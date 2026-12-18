// RFC-717 (RFC-294 W9-E, third batch) — source guards of the archive members (design §3 "守卫"):
//   1. platform holds no archive member: the four platform files are gone and no platform code names a member
//      operation (the RFC-317 exceptions they needed are gone — `rfc317-table-ownership.test.ts`);
//   2. every directory-tree copy of a member keeps symbolic links verbatim (`copyTreePreservingLinks`; a bare
//      `cpSync(…, { recursive: true })` rewrites relative links into absolute ones) — the member copies only: the
//      frozen converter paths and the skill store's own version snapshots are outside RFC-717;
//   3. every assembly binds the members once, in bootstrap — both daemons (they run the restore door of
//      `POST /api/restore`, whose skills check is the skills member's: an assembly without it would silently drop the
//      check), the restore drivers (CLI backup / restore, the boot's restore step) and the two hosted builders
//      (workflow export only); the owners implement the ports structurally (no owner imports the port — RFC-562);
//   4. both providers' restore doors run the skills member's check (SQLite at the door and at stage; PostgreSQL in the
//      archive inspection at the door and at stage).
// Negative fixtures: each predicate is also run on a hand-written violating source text.
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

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

/** The code of a source with its comments removed. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
}

const MEMBER_OPERATIONS = [
  'exportWorkflows',
  'captureWorktrees',
  'reconstructWorktrees',
  'assertBackupSkillsPayload',
  'dbHasSkillRows',
  'assemblePortableBackupPayload',
]
export function platformMemberCode(sources: readonly Source[]): string[] {
  return sources
    .filter((entry) => entry.file.startsWith('platform/'))
    .flatMap((entry) =>
      MEMBER_OPERATIONS.filter((name) => new RegExp(`\\b${name}\\b`).test(code(entry.text))).map(
        (name) => `${entry.file}: ${name}`,
      ),
    )
}

/** Files that copy a member's directory tree. */
const TREE_COPIERS = [
  'modules/resource-catalog/infrastructure/local/archiveMembers.ts',
  'modules/system-operations/infrastructure/local/sqliteBackupSnapshot.ts',
  'modules/system-operations/infrastructure/local/portableBackupPayload.ts',
  'modules/system-operations/infrastructure/local/sqliteRestoreGeneration.ts',
  'modules/system-operations/infrastructure/postgresqlRestoreGeneration.ts',
  'modules/task-execution/infrastructure/local/worktreeArchive.ts',
  'platform/persistence/sqlite/rawDbSnapshot.ts',
]
/** A recursive `cpSync` (it rewrites relative symbolic links) instead of the link-preserving tree copy. */
export function linkRewritingCopies(sources: readonly Source[]): string[] {
  return sources
    .filter((entry) => {
      const text = code(entry.text)
      for (let at = text.indexOf('cpSync('); at > -1; at = text.indexOf('cpSync(', at + 1)) {
        // The call's argument list: up to the parenthesis that closes `cpSync(`.
        let depth = 0
        let end = at + 'cpSync'.length
        for (; end < text.length; end++) {
          if (text[end] === '(') depth++
          else if (text[end] === ')' && --depth === 0) break
        }
        if (/recursive:\s*true/.test(text.slice(at, end))) return true
      }
      return false
    })
    .map((entry) => entry.file)
}

describe('RFC-717 archive member guards', () => {
  test('the scanned corpus is the whole backend source tree (an empty scan would be a false green)', () => {
    expect(files.length).toBeGreaterThanOrEqual(3000)
  })

  test('platform holds no archive member: the files are gone, no platform code names a member operation', () => {
    for (const gone of [
      'platform/persistence/portableApplicationAssets.ts',
      'platform/persistence/portableBackupArchive.ts',
      'platform/persistence/worktreeBackup.ts',
      'platform/persistence/workflowCatalogPredicate.ts',
    ])
      expect([gone, existsSync(join(SRC, gone))]).toEqual([gone, false])
    expect(platformMemberCode(files)).toEqual([])
    expect(
      platformMemberCode([
        {
          file: 'platform/persistence/x.ts',
          text: 'export async function exportWorkflows() {}',
        },
        { file: 'platform/persistence/y.ts', text: '// exportWorkflows in a comment is fine' },
      ]),
    ).toEqual(['platform/persistence/x.ts: exportWorkflows'])
  })

  test('every member tree copy keeps symbolic links (no recursive cpSync in the member copies)', () => {
    expect(linkRewritingCopies(TREE_COPIERS.map((file) => ({ file, text: source(file) })))).toEqual(
      [],
    )
    expect(source('platform/persistence/treeCopy.ts')).toContain('verbatimSymlinks: true')
    expect(
      linkRewritingCopies([
        {
          file: 'modules/x.ts',
          text: "cpSync(join(staged, 'skills'), temporary, { recursive: true })",
        },
        { file: 'modules/y.ts', text: "cpSync(join(appHome, 'config.json'), target)" },
      ]),
    ).toEqual(['modules/x.ts'])
  })

  // Design §0.5 / §0.6 (design gate M19, M44): the record of a worktree the restore creates is written BEFORE
  // `git worktree add` (a kill between the two would leave a half-built worktree with no record, skipped as
  // pre-existing on resume — D2 again), and the SQLite rollback parks before it touches the pointer, config or skills
  // (a failed park leaves nothing half rolled back; `rfc717-archive-members` injects that failure).
  test('order: the record precedes `git worktree add`; a park moves across volumes; the SQLite rollback parks before the pointer', () => {
    const member = code(source('modules/task-execution/infrastructure/local/worktreeArchive.ts'))
    const reconstruct = member.slice(
      member.indexOf('export async function reconstructWorktreeRows('),
      member.indexOf('export async function parkRestoredWorktrees('),
    )
    const record = reconstruct.indexOf('.started`, { worktreePath, repoPath })')
    const add = reconstruct.indexOf("['worktree', 'add',")
    expect(record).toBeGreaterThan(-1)
    expect(add).toBeGreaterThan(record)
    // A park moves through the tree move that copies across file systems (`EXDEV`), never a bare rename.
    const parking = member.slice(member.indexOf('export async function parkRestoredWorktrees('))
    expect(parking).toContain('moveTreePreservingLinks(record.worktreePath, target)')
    expect(parking).not.toContain('renameSync(')
    expect(code(source('platform/persistence/treeCopy.ts'))).toContain("code !== 'EXDEV'")
    const sqlite = code(
      source('modules/system-operations/infrastructure/local/sqliteRestoreGeneration.ts'),
    )
    const rollback = sqlite.slice(sqlite.indexOf('async rollback('))
    const park = rollback.indexOf('input.members.worktrees.rollback(')
    expect(park).toBeGreaterThan(-1)
    for (const later of [
      'readGenerationPointerV2(pointerPath)',
      "join(previous, 'config.json')",
      'input.members.skills.rollback(',
    ])
      expect(rollback.indexOf(later)).toBeGreaterThan(park)
  })

  test('bootstrap binds the members in every assembly; the owners implement them structurally', () => {
    const sessions = source('bootstrap/daemonSessionAdapters.ts')
    expect(sessions.split('members: composeBackupArchiveMembers()').length - 1).toBe(2)
    expect(source('bootstrap/restoreDrivers.ts')).toContain(
      'members: composeBackupArchiveMembers()',
    )
    for (const hosted of ['bootstrap/crewstation.ts', 'bootstrap/crewstationMaintenance.ts'])
      expect([
        hosted,
        source(hosted).includes('workflows: composeHostedWorkflowArchiveExport()'),
      ]).toEqual([hosted, true])
    const members = source('bootstrap/backupArchiveMembers.ts')
    for (const factory of [
      'createWorkflowArchiveExport()',
      'createSkillsArchiveMember()',
      'createWorktreeArchiveMember(',
    ])
      expect(members).toContain(factory)
    // No owner imports the port (structural binding: no new required context edge).
    const portImporters = (sources: readonly Source[]) =>
      sources
        .filter(
          (entry) =>
            (entry.file.startsWith('modules/resource-catalog/') ||
              entry.file.startsWith('modules/task-execution/')) &&
            /ports\/backupArchiveMembers'|composition\/required-ports'/.test(entry.text) &&
            /\b(?:WorkflowArchiveExport|SkillsArchiveMember|WorktreeArchiveMember|BackupArchiveMembers)\b/.test(
              entry.text,
            ),
        )
        .map((entry) => entry.file)
    expect(portImporters(files)).toEqual([])
    expect(
      portImporters([
        {
          file: 'modules/task-execution/infrastructure/local/x.ts',
          text: "import type { WorktreeArchiveMember } from '@/modules/system-operations/composition/required-ports'",
        },
      ]),
    ).toEqual(['modules/task-execution/infrastructure/local/x.ts'])
  })

  test('both providers run the skills member at the restore door and again at stage', () => {
    const sqlite = source(
      'modules/system-operations/infrastructure/local/sqliteRestoreGeneration.ts',
    )
    const door = sqlite.slice(sqlite.indexOf('async validate('), sqlite.indexOf('async stage('))
    expect(door).toContain('checkPayload: (extracted, incomingDb) =>')
    const inspect = sqlite.slice(
      sqlite.indexOf('const inspect = async'),
      sqlite.indexOf('const adapter:'),
    )
    expect(inspect).toContain('await checkSkillsPayload(')
    const postgresql = source(
      'modules/system-operations/infrastructure/postgresqlRestoreGeneration.ts',
    )
    const pgDoor = postgresql.slice(
      postgresql.indexOf('async validate('),
      postgresql.indexOf('async stage('),
    )
    expect(pgDoor).toContain('inspectExtracted: (extracted, verified) =>')
    expect(pgDoor).toContain('input.members.skills.validate(')
    const pgStage = postgresql.slice(
      postgresql.indexOf('async stage('),
      postgresql.indexOf('async replaceStep('),
    )
    expect(pgStage.indexOf('input.members.skills.validate(')).toBeGreaterThan(-1)
    expect(pgStage.indexOf('input.members.skills.validate(')).toBeLessThan(
      pgStage.indexOf('replayExtractedPortableDatabaseBackup('),
    )
  })
})
