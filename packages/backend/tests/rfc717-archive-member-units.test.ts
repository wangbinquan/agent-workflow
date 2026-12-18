// RFC-717 — the pure decisions and the journal shape of the archive members (no processes, no database):
//   · Task Execution's worktree decisions (D2 redo, D3 park) as a table;
//   · the restore journal records `worktreesSkipped` / `worktreesParked` only when there is one (an operation without
//     them keeps RFC-715's bytes; RFC-715 journals stay readable) and bounds them like the backup receipt;
//   · the skills member's stage / swap / rollback are idempotent (a killed replacement step runs again);
//   · a rollback parks a worktree rebuilt after an earlier park next to it (`<taskId>-1`), and moves a worktree on
//     another volume by copying it (links verbatim) and removing it (implementation gate S3).
import { afterAll, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  decideWorktreeReconstruction,
  worktreeParkedOnRollback,
} from '@/modules/task-execution/domain/worktreeArchive'
import {
  newRestoreOperation,
  parseRestoreOperation,
  reviseRestoreOperation,
  serializeRestoreOperation,
  type RestoreOperation,
} from '@/modules/system-operations/domain/restoreOperation'
import { createSkillsArchiveMember } from '@/modules/resource-catalog/infrastructure/local/archiveMembers'
import { parkRestoredWorktrees } from '@/modules/task-execution/infrastructure/local/worktreeArchive'
import { moveTreePreservingLinks } from '@/platform/persistence/treeCopy'
import { restoreOperationCommand } from '@/cli/restore'

const roots: string[] = []
const temp = (prefix: string) => {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('RFC-717 worktree decisions (Task Execution domain)', () => {
  test('reconstruction: missing → create; ours unfinished → redo; ours done → counted; not ours → never touched', () => {
    const table = [
      [{ started: false, done: false, present: false }, 'create'],
      [{ started: true, done: false, present: false }, 'create'],
      [{ started: true, done: true, present: false }, 'create'],
      [{ started: false, done: false, present: true }, 'present'],
      [{ started: false, done: true, present: true }, 'present'],
      [{ started: true, done: false, present: true }, 'redo'],
      [{ started: true, done: true, present: true }, 'reconstructed'],
    ] as const
    for (const [input, action] of table)
      expect([input, decideWorktreeReconstruction(input)]).toEqual([input, action])
  })

  test('rollback parks only a worktree this operation started and that is still on disk', () => {
    expect(worktreeParkedOnRollback({ started: true, present: true })).toBeTrue()
    expect(worktreeParkedOnRollback({ started: true, present: false })).toBeFalse()
    expect(worktreeParkedOnRollback({ started: false, present: true })).toBeFalse()
  })
})

function replaced(): RestoreOperation {
  let operation = newRestoreOperation({
    mode: 'cold',
    provider: 'sqlite',
    artifactDigest: `sha256:${'a'.repeat(64)}`,
    artifactBytes: 1,
    boundGenerationId: 'dbg_rfc717_bound_01',
    boundPointerDigest: `sha256:${'b'.repeat(64)}`,
    options: { noSafetyBackup: true, noMigrate: false, skipIntegrityCheck: false },
    owner: { pid: 1, host: 'h', nonce: 'n', at: 1 },
    now: 1,
  })
  operation = reviseRestoreOperation(
    operation,
    {
      kind: 'staged',
      staged: {
        direction: 'same',
        migrated: false,
        safetyBackupPath: null,
        filesystemSafetyBackupPath: null,
        restoredConfig: false,
        restoredSkills: true,
        includesWorktrees: true,
        sourceGenerationId: null,
        tableRows: {},
      },
    },
    2,
  )
  for (const step of [
    'config-swapped',
    'skills-swapped',
    'pointer-retained',
    'pointer-written',
  ] as const)
    operation = reviseRestoreOperation(operation, { kind: 'step', step }, 3)
  return reviseRestoreOperation(operation, { kind: 'replaced' }, 4)
}

describe('RFC-717 restore journal: skipped and parked worktrees', () => {
  test('a verification without skips keeps RFC-715 bytes; skips are recorded and bounded', () => {
    const plain = reviseRestoreOperation(
      replaced(),
      {
        kind: 'verified',
        result: { normalized: {}, worktreesReconstructed: 1, worktreesSkipped: [] },
      },
      5,
    )
    expect(plain.payload.result).toEqual({
      normalized: {},
      worktreesReconstructed: 1,
      cleaned: false,
    })
    expect(serializeRestoreOperation(plain)).not.toContain('worktreesSkipped')
    const skipped = reviseRestoreOperation(
      replaced(),
      {
        kind: 'verified',
        result: {
          normalized: {},
          worktreesReconstructed: 0,
          worktreesSkipped: [
            {
              taskId: '01J71700000000000000000001',
              reason: 'worktree already present (not overwritten)',
            },
            { taskId: '', reason: 'x'.repeat(900) },
          ],
        },
      },
      5,
    )
    expect(skipped.payload.result?.worktreesSkipped).toEqual([
      {
        taskId: '01J71700000000000000000001',
        reason: 'worktree already present (not overwritten)',
      },
      { taskId: '(none)', reason: 'x'.repeat(500) },
    ])
    expect(parseRestoreOperation(serializeRestoreOperation(skipped))).toEqual(skipped)
  })

  test('a rollback records the parked worktrees only when there are some', () => {
    const verified = reviseRestoreOperation(
      replaced(),
      { kind: 'verified', result: { normalized: {}, worktreesReconstructed: 1 } },
      5,
    )
    const none = reviseRestoreOperation(verified, { kind: 'rolled-back', worktreesParked: [] }, 6)
    expect('worktreesParked' in none.payload).toBeFalse()
    const parked = reviseRestoreOperation(
      verified,
      { kind: 'rolled-back', worktreesParked: ['01J71700000000000000000001'] },
      6,
    )
    expect(parked.payload.worktreesParked).toEqual(['01J71700000000000000000001'])
    expect(parseRestoreOperation(serializeRestoreOperation(parked))).toEqual(parked)
  })

  test('an RFC-715 journal (no RFC-717 fields) still parses and keeps its digest', () => {
    const verified = reviseRestoreOperation(
      replaced(),
      {
        kind: 'verified',
        result: { normalized: { 'task-execution.suspendedTasks': 1 }, worktreesReconstructed: 2 },
      },
      5,
    )
    const text = serializeRestoreOperation(verified)
    expect(text).not.toContain('worktreesSkipped')
    expect(text).not.toContain('worktreesParked')
    expect(parseRestoreOperation(text).digest).toBe(verified.digest)
  })
})

describe('RFC-717 skills archive member: stage / swap / rollback', () => {
  const skills = createSkillsArchiveMember()
  const tree = (root: string, name: string, content: string) => {
    mkdirSync(join(root, 'skills', name, 'files'), { recursive: true })
    writeFileSync(join(root, 'skills', name, 'files', 'SKILL.md'), content)
  }

  test('swap parks the live tree once; a resumed swap never parks the restored tree; rollback puts it back', async () => {
    const root = temp('rfc717-skills-')
    const appHome = join(root, 'home')
    const extract = join(root, 'extract')
    const staged = join(root, 'staged')
    const previous = join(root, 'previous')
    tree(appHome, 'live', 'live\n')
    tree(extract, 'restored', 'restored\n')
    mkdirSync(staged, { recursive: true })
    expect(await skills.stage(extract, staged)).toEqual({ restored: true })
    await skills.swap(staged, previous, appHome)
    expect(readdirSync(join(appHome, 'skills'))).toEqual(['restored'])
    expect(readdirSync(join(previous, 'skills'))).toEqual(['live'])
    // Run again (a kill after the swap, before its journal step): the parked original stays the original.
    await skills.swap(staged, previous, appHome)
    expect(readdirSync(join(previous, 'skills'))).toEqual(['live'])
    expect(readdirSync(join(appHome, 'skills'))).toEqual(['restored'])
    await skills.rollback(previous, appHome)
    expect(readdirSync(join(appHome, 'skills'))).toEqual(['live'])
    await skills.rollback(previous, appHome)
    expect(readFileSync(join(appHome, 'skills', 'live', 'files', 'SKILL.md'), 'utf8')).toBe(
      'live\n',
    )
  })

  test('a home without a skills tree parks an empty one (rollback removes the restored tree)', async () => {
    const root = temp('rfc717-skills-fresh-')
    const appHome = join(root, 'home')
    mkdirSync(appHome, { recursive: true })
    const staged = join(root, 'staged')
    mkdirSync(staged, { recursive: true })
    expect(await skills.stage(join(root, 'no-extract'), staged)).toEqual({ restored: false })
    expect(readdirSync(join(staged, 'skills'))).toEqual([])
    tree(staged, 'restored', 'restored\n')
    await skills.swap(staged, join(root, 'previous'), appHome)
    expect(readdirSync(join(root, 'previous', 'skills'))).toEqual([])
    await skills.rollback(join(root, 'previous'), appHome)
    expect(readdirSync(join(appHome, 'skills'))).toEqual([])
  })

  test('contribute counts files (symlinks included) and copies nothing when the home has no tree', async () => {
    const root = temp('rfc717-skills-contribute-')
    expect(await skills.contribute(join(root, 'archive'), join(root, 'none'))).toEqual({ files: 0 })
    expect(existsSync(join(root, 'archive', 'skills'))).toBeFalse()
    tree(join(root, 'home'), 'a', 'a\n')
    tree(join(root, 'home'), 'b', 'b\n')
    mkdirSync(join(root, 'archive'), { recursive: true })
    expect(await skills.contribute(join(root, 'archive'), join(root, 'home'))).toEqual({ files: 2 })
  })
})

describe('RFC-717 worktree member: rollback parking is idempotent and needs a record', () => {
  test('no record → nothing parked; a record whose worktree is gone → nothing parked', async () => {
    const root = temp('rfc717-park-')
    const work = join(root, 'work')
    expect(await parkRestoredWorktrees(work, join(root, 'parked'))).toEqual({ parked: [] })
    mkdirSync(join(work, 'worktrees'), { recursive: true })
    writeFileSync(
      join(work, 'worktrees', '01J71700000000000000000001.started'),
      JSON.stringify({ worktreePath: join(root, 'gone'), repoPath: join(root, 'no-repo') }),
    )
    // A record with a forged (non-ULID) name is ignored.
    writeFileSync(
      join(work, 'worktrees', '..evil.started'),
      JSON.stringify({ worktreePath: root, repoPath: root }),
    )
    expect(await parkRestoredWorktrees(work, join(root, 'parked'))).toEqual({ parked: [] })
    expect(existsSync(root)).toBeTrue()
    mkdirSync(join(root, 'gone'))
    writeFileSync(join(root, 'gone', 'f'), 'x')
    expect(await parkRestoredWorktrees(work, join(root, 'parked'))).toEqual({
      parked: ['01J71700000000000000000001'],
    })
    expect(readFileSync(join(root, 'parked', '01J71700000000000000000001', 'f'), 'utf8')).toBe('x')
    // Again (a retried rollback): nothing left in place, nothing moved twice — and the earlier park is still reported,
    // because the parked folders are the record.
    expect(await parkRestoredWorktrees(work, join(root, 'parked'))).toEqual({
      parked: ['01J71700000000000000000001'],
    })
    expect(readdirSync(join(root, 'parked'))).toEqual(['01J71700000000000000000001'])
  })

  // A restore resumed after a rollback that parked a worktree rebuilds it; the next rollback parks it beside the first.
  test('a worktree rebuilt after an earlier park is parked beside it as <taskId>-1; both are kept', async () => {
    const root = temp('rfc717-park-again-')
    const work = join(root, 'work')
    const parked = join(root, 'parked')
    const worktree = join(root, 'worktree')
    const taskId = '01J71700000000000000000001'
    mkdirSync(join(work, 'worktrees'), { recursive: true })
    writeFileSync(
      join(work, 'worktrees', `${taskId}.started`),
      JSON.stringify({ worktreePath: worktree, repoPath: join(root, 'no-repo') }),
    )
    mkdirSync(worktree)
    writeFileSync(join(worktree, 'file.txt'), 'first\n')
    expect(await parkRestoredWorktrees(work, parked)).toEqual({ parked: [taskId] })
    mkdirSync(worktree)
    writeFileSync(join(worktree, 'file.txt'), 'second\n')
    expect(await parkRestoredWorktrees(work, parked)).toEqual({ parked: [taskId, `${taskId}-1`] })
    expect(readFileSync(join(parked, taskId, 'file.txt'), 'utf8')).toBe('first\n')
    expect(readFileSync(join(parked, `${taskId}-1`, 'file.txt'), 'utf8')).toBe('second\n')
    expect(existsSync(worktree)).toBeFalse()
  })

  test('across file systems (EXDEV) a parked tree is copied with its links and modes, then removed', () => {
    const root = temp('rfc717-park-exdev-')
    const source = join(root, 'worktree')
    mkdirSync(join(source, 'bin'), { recursive: true })
    writeFileSync(join(source, 'file.txt'), 'kept\n')
    writeFileSync(join(source, 'bin', 'run.sh'), '#!/bin/sh\n')
    chmodSync(join(source, 'bin', 'run.sh'), 0o755)
    symlinkSync('../file.txt', join(source, 'bin', 'link'))
    const crossDevice = () => {
      throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' })
    }
    const target = join(root, 'parked', 'task')
    mkdirSync(join(root, 'parked'))
    moveTreePreservingLinks(source, target, crossDevice)
    expect(existsSync(source)).toBeFalse()
    expect(readFileSync(join(target, 'file.txt'), 'utf8')).toBe('kept\n')
    expect(readlinkSync(join(target, 'bin', 'link'))).toBe('../file.txt')
    expect(readFileSync(join(target, 'bin', 'link'), 'utf8')).toBe('kept\n')
    expect(lstatSync(join(target, 'bin', 'run.sh')).mode & 0o777).toBe(0o755)
    // Any other failure is the caller's: nothing is copied and the source stays.
    const denied = () => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    }
    mkdirSync(source)
    expect(() => moveTreePreservingLinks(source, join(root, 'parked', 'other'), denied)).toThrow(
      'EACCES',
    )
    expect(existsSync(source)).toBeTrue()
    expect(existsSync(join(root, 'parked', 'other'))).toBeFalse()
    // Without an injected move it is a plain rename.
    moveTreePreservingLinks(source, join(root, 'parked', 'renamed'))
    expect(existsSync(source)).toBeFalse()
    expect(existsSync(join(root, 'parked', 'renamed'))).toBeTrue()
  })
})

// Proposal §5 / AC-4 (design gate N4): `restore rollback` and `restore status` say where the parked worktrees are and
// which captured worktrees verification did not rebuild; an operation without either prints exactly what RFC-715 did.
describe('RFC-717 restore CLI: parked and skipped worktrees are listed', () => {
  const operation = (extra: Record<string, unknown>) => ({
    payload: {
      operationId: 'op-1',
      mode: 'cold',
      provider: 'sqlite',
      phase: 'verified',
      status: 'rolled-back',
      boundGenerationId: 'gen-0',
      generationId: 'gen-1',
      times: { acceptedAt: 0, stagedAt: 0, replacedAt: 0, verifiedAt: 0 },
      failure: null,
      endReason: 'rollback',
      ...extra,
    },
  })
  const deps = (op: ReturnType<typeof operation>) => ({
    status: async () => ({ operation: op, rollback: null }),
    resume: async () => op,
    rollback: async () => op,
    cancel: async () => ({ cleared: false, operation: null }),
  })

  test('rollback output names the parked folders under the data directory; status lists the skipped ones', async () => {
    const op = operation({
      worktreesParked: ['01J71700000000000000000001', '01J71700000000000000000002-1'],
      result: {
        normalized: {},
        worktreesReconstructed: 1,
        worktreesSkipped: [
          {
            taskId: '01J71700000000000000000003',
            reason: 'worktree already present (not overwritten)',
          },
        ],
        cleaned: true,
      },
    })
    const rolledBack = await restoreOperationCommand('rollback', ['op-1'], deps(op), {
      dataDirectory: '/data',
    })
    expect(rolledBack.status).toBe('ok')
    expect(rolledBack.output).toContain(
      `  parked:     2 worktree(s) in ${join('/data', 'restore-operations', 'op-1', 'rolled-back-worktrees')}: 01J71700000000000000000001, 01J71700000000000000000002-1\n`,
    )
    const status = await restoreOperationCommand('status', [], deps(op), { dataDirectory: '/data' })
    expect(status.output).toContain(
      '  worktrees:  1 not rebuilt: 01J71700000000000000000003 (worktree already present (not overwritten))\n',
    )
  })

  test('a long list is cut at ten; without a data directory the location is named relative to it', async () => {
    const names = Array.from(
      { length: 12 },
      (_, i) => `01J717000000000000000000${String(i).padStart(2, '0')}`,
    )
    const out = await restoreOperationCommand(
      'rollback',
      ['op-1'],
      deps(operation({ worktreesParked: names })),
    )
    expect(out.output).toContain(
      `12 worktree(s) in ${join('<data directory>', 'restore-operations', 'op-1', 'rolled-back-worktrees')}: ${names.slice(0, 10).join(', ')}, … (2 more)\n`,
    )
  })

  test('an operation without parked or skipped worktrees prints no such line', async () => {
    const out = await restoreOperationCommand(
      'rollback',
      ['op-1'],
      deps(operation({ result: null })),
    )
    expect(out.output).not.toContain('parked:')
    expect(out.output).not.toContain('worktrees:')
  })
})
