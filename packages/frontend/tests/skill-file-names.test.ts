// RFC-746 E — the names of new files, before anything is saved. The page asks the shared rule, so it stores what the
// backend would, refuses what the backend would, and says so in the same words.
//
// Before, it had a rule of its own: `./a.md` was sent as typed and its receipt then named another file, `a..b.md` was
// refused, and a name that clashed with another file was found out only after half of the changes had been saved.

import { describe, expect, test } from 'vitest'
import {
  skillFilePathInvalidText,
  skillPathConflictText,
  type FileNode,
} from '@agent-workflow/shared'
import { ApiError } from '../src/api/client'
import {
  captureSkillSavePlan,
  createSkillCompositeDraft,
  editSkillFile,
  editSkillMetadata,
  newSkillFileName,
  receiveSkillFile,
  stageSkillFileCreate,
  stageSkillFileDelete,
  undoDeleteConflict,
  type SkillCompositeDraftState,
} from '../src/lib/skill-composite-draft'

const file = (path: string): FileNode => ({ path, type: 'file' })
const folder = (path: string): FileNode => ({ path, type: 'dir' })

const TREE = [file('SKILL.md'), folder('docs'), file('docs/a.md'), file('notes.md')]

const nothingStaged = () =>
  createSkillCompositeDraft({
    name: 'sk1',
    description: 'd',
    bodyMd: 'body',
    frontmatterExtra: {},
    token: 'T1',
  })
/** As the page does it: a file is loaded when it is selected, and only then can it be marked. */
const markDeleted = (state: SkillCompositeDraftState, path: string) =>
  stageSkillFileDelete(receiveSkillFile(state, path, 'stored', 1), path)

const nameIn = (state: SkillCompositeDraftState, typed: string, tree = TREE) =>
  newSkillFileName(tree, state.files, typed)

describe('the name a new file gets', () => {
  test.each([
    ['new.md', 'new.md'],
    ['  new.md ', 'new.md'],
    ['./new.md', 'new.md'],
    ['docs//new.md', 'docs/new.md'],
    ['docs\\new.md', 'docs/new.md'],
    ['docs/./new.md/', 'docs/new.md'],
    // Two dots inside a name are no way out of the folder.
    ['a..b.md', 'a..b.md'],
    ['中文 说明.md', '中文 说明.md'],
  ])('%j is stored as %j', (typed, path) => {
    expect(nameIn(nothingStaged(), typed)).toEqual({ ok: true, path })
  })

  test.each([
    ['', 'skills.fileErrPathRequired'],
    ['   ', 'skills.fileErrPathRequired'],
    ['SKILL.md', 'skills.fileErrMainFileProtected'],
    ['./skill.md', 'skills.fileErrMainFileProtected'],
    ['notes.md', 'skills.fileErrAlreadyExists'],
    ['docs\\a.md', 'skills.fileErrAlreadyExists'],
  ])('%j is refused with %s', (typed, refusal) => {
    expect(nameIn(nothingStaged(), typed)).toEqual({ ok: false, refusal })
  })

  test.each([
    ['docs/../x.md', 'parent'],
    ['/x.md', 'absolute'],
    ['C:/x.md', 'drive'],
    ['./', 'empty'],
    ['文'.repeat(86), 'too-long'],
  ] as const)('%j cannot be a name, and the page says what the backend would', (path, reason) => {
    const refusal = new ApiError(
      422,
      'skill-file-path-invalid',
      skillFilePathInvalidText(path, reason),
      { path, reason },
    )
    expect(nameIn(nothingStaged(), path)).toEqual({ ok: false, refusal })
    expect(nameIn(nothingStaged(), path)).toMatchObject({ refusal: { details: { path, reason } } })
  })

  test.each([
    ['docs', { path: 'docs', existing: 'docs/a.md', kind: 'file-folder' }],
    ['notes.md/x.md', { path: 'notes.md/x.md', existing: 'notes.md', kind: 'file-folder' }],
    ['./SKILL.md/x.md', { path: 'SKILL.md/x.md', existing: 'SKILL.md', kind: 'file-folder' }],
    ['Notes.md', { path: 'Notes.md', existing: 'notes.md', kind: 'case' }],
    ['Docs/b.md', { path: 'Docs', existing: 'docs', kind: 'case' }],
  ] as const)('%j clashes with a file that is there, and is not staged', (typed, conflict) => {
    const answer = nameIn(nothingStaged(), typed)
    if (answer.ok || !(answer.refusal instanceof ApiError)) throw new Error('it was let in')
    const wanted = typed.replace(/^\.\//, '')
    expect(answer.refusal).toMatchObject({
      status: 409,
      code: 'skill-file-path-conflict',
      message: skillPathConflictText(wanted, conflict),
      details: conflict,
    })
  })

  test('a file that is only staged counts as well', () => {
    const state = stageSkillFileCreate(nothingStaged(), 'new/a.md')
    expect(nameIn(state, 'new/b.md')).toEqual({ ok: true, path: 'new/b.md' })
    expect(nameIn(state, './new/a.md')).toEqual({
      ok: false,
      refusal: 'skills.fileErrAlreadyExists',
    })
    expect(nameIn(state, 'new')).toMatchObject({ refusal: { details: { existing: 'new/a.md' } } })
    expect(nameIn(state, 'New/b.md')).toMatchObject({ refusal: { details: { existing: 'new' } } })
  })

  test('a file that is marked for deletion stands in nobody’s way any more', () => {
    const state = markDeleted(nothingStaged(), 'docs/a.md')
    expect(nameIn(state, 'docs')).toEqual({ ok: true, path: 'docs' })
    expect(nameIn(state, 'Docs/a.md')).toEqual({ ok: true, path: 'Docs/a.md' })
    // It has a row, where the deletion can be taken back.
    expect(nameIn(state, 'docs/a.md')).toEqual({
      ok: false,
      refusal: 'skills.fileErrAlreadyExists',
    })
  })

  test('names an older release stored are known as they are, and do not count against each other', () => {
    const old = [
      file('SKILL.md'),
      file('C:/d.md'),
      file('docs'),
      folder('docs'),
      file('docs/a.md'),
      file('Case.md'),
      file('case.md'),
    ]
    expect(nameIn(nothingStaged(), 'C:/d.md', old)).toEqual({
      ok: false,
      refusal: 'skills.fileErrAlreadyExists',
    })
    expect(nameIn(nothingStaged(), 'other/new.md', old)).toEqual({ ok: true, path: 'other/new.md' })
    expect(nameIn(nothingStaged(), 'docs/b.md', old)).toMatchObject({
      refusal: { details: { path: 'docs/b.md', existing: 'docs', kind: 'file-folder' } },
    })
  })
})

describe('taking a deletion back', () => {
  test('is refused while a file that was added since then would clash with it', () => {
    let state = markDeleted(nothingStaged(), 'docs/a.md')
    expect(undoDeleteConflict(TREE, state.files, 'docs/a.md')).toBeNull()
    state = stageSkillFileCreate(state, 'other.md')
    expect(undoDeleteConflict(TREE, state.files, 'docs/a.md')).toBeNull()
    state = stageSkillFileCreate(state, 'docs')
    expect(undoDeleteConflict(TREE, state.files, 'docs/a.md')).toMatchObject({
      code: 'skill-file-path-conflict',
      details: { path: 'docs', existing: 'docs/a.md', kind: 'file-folder' },
    })
  })

  test('is not refused for a clash that was stored before', () => {
    const old = [file('SKILL.md'), file('docs'), folder('docs'), file('docs/a.md')]
    const state = markDeleted(nothingStaged(), 'docs')
    expect(undoDeleteConflict(old, state.files, 'docs')).toBeNull()
  })
})

// The deleted file may be what keeps the written one out: a folder goes with its last file.
test('all deletions are saved before anything is written', () => {
  let state = editSkillMetadata(nothingStaged(), { description: 'next', bodyMd: 'body' })
  state = stageSkillFileCreate(state, 'docs')
  state = stageSkillFileCreate(state, 'added.md')
  state = editSkillFile(receiveSkillFile(state, 'notes.md', 'stored', 1), 'notes.md', 'changed')
  state = markDeleted(state, 'docs/z.md')
  state = markDeleted(state, 'docs/a.md')
  expect(
    captureSkillSavePlan(state).map((step) =>
      step.kind === 'metadata' ? step.kind : `${step.op} ${step.path}`,
    ),
  ).toEqual([
    'metadata',
    'delete docs/a.md',
    'delete docs/z.md',
    'put added.md',
    'put docs',
    'put notes.md',
  ])
})
