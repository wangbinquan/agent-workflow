// RFC-511 — 源码控制的端口完整性核对（RFC-294 S10）。
//
// 行为：每个核对接受齐全的值、拒绝缺方法或缺字段的值并抛原文错误；候选效果工厂区分操作宿主与分步工厂。
// 位置与组合文件的形状由一般规则管（rfc515-composition-assembly-only、RFC-376 的分层门）。
import { describe, expect, test } from 'bun:test'

import { requireConflictMergeWorkspaceEffects } from '@/modules/source-control/application/conflictMerge'
import { requireRepositoryCandidateEffectsFactory } from '@/modules/source-control/application/repositoryCandidateEffects'
import {
  requireIsolationWorkspaceFactory,
  requireIsolationWorkspaceScope,
  requireRepositoryGitWorkspaceFactory,
  requireRepositoryGitWorkspaceScope,
  requireRepositoryWorkspaceReadQueries,
  requireWorkspaceExcludeParticipant,
  requireWorkspaceUploadContent,
  requireWorkspaceUploadContentFactory,
} from '@/modules/source-control/application/workspacePorts'

// ④ Behaviour, through the new locations.

const fn = () => undefined
const methods = (names: readonly string[]) => Object.fromEntries(names.map((name) => [name, fn]))
const ISOLATION_SCOPE = [
  'recoverKey',
  'chooseGeneration',
  'create',
  'restore',
  'head',
  'submodulePresence',
  'changedFiles',
  'blobHashes',
  'snapshot',
  'merge',
  'catchUp',
  'undoShard',
  'discard',
  'resolveConflict',
  'completeHumanConflict',
]
const GIT_SCOPE = [
  'run',
  'hasSubmodules',
  'effectiveSubmodules',
  'withPreviewIndex',
  'subrepository',
]
const UPLOAD_CONTENT = ['prepareTarget', 'file', 'entry', 'read', 'remove', 'write']
const READ_QUERIES = ['exists', 'isGitWorkTree', 'gitDiffSnapshot', 'worktreeDiff', 'isolationRoot']
const MERGE_EFFECTS = [
  'allocate',
  'cloneBaseline',
  'run',
  'installPlatformExclude',
  'readConflictFile',
  'mergeHeadExists',
  'discard',
]
const without = (names: readonly string[], missing: string) =>
  methods(names.filter((name) => name !== missing))

describe('RFC-511 ④ 端口完整性核对', () => {
  test('隔离工作区：作用域的 15 个方法与工厂的 bind', () => {
    // RFC-570: the two receiver checks take the port types, like the factory checks; the stand-ins are cast.
    expect(() => requireIsolationWorkspaceScope(methods(ISOLATION_SCOPE) as never)).not.toThrow()
    for (const missing of ISOLATION_SCOPE)
      expect(() =>
        requireIsolationWorkspaceScope(without(ISOLATION_SCOPE, missing) as never),
      ).toThrow(new TypeError('Isolation requires a complete workspace scope'))
    for (const value of [null, 'scope', 7, { ...methods(ISOLATION_SCOPE), create: 'x' }])
      expect(() => requireIsolationWorkspaceScope(value as never)).toThrow(
        new TypeError('Isolation requires a complete workspace scope'),
      )
    expect(() => requireIsolationWorkspaceFactory({ bind: fn } as never)).not.toThrow()
    for (const factory of [null, {}, { bind: 'x' }])
      expect(() => requireIsolationWorkspaceFactory(factory as never)).toThrow(
        new TypeError('Isolation requires a complete workspace factory'),
      )
  })

  test('仓库 Git 工作区：作用域的 workspaceRef 与 5 个方法、工厂的 bind', () => {
    const scope = { workspaceRef: '/work', ...methods(GIT_SCOPE) }
    expect(() => requireRepositoryGitWorkspaceScope(scope)).not.toThrow()
    expect(() => requireRepositoryGitWorkspaceScope({ ...scope, workspaceRef: 1 })).toThrow(
      new TypeError('Repository Git requires a complete workspace scope'),
    )
    for (const missing of GIT_SCOPE)
      expect(() =>
        requireRepositoryGitWorkspaceScope({
          workspaceRef: '/work',
          ...without(GIT_SCOPE, missing),
        }),
      ).toThrow(new TypeError('Repository Git requires a complete workspace scope'))
    expect(() => requireRepositoryGitWorkspaceFactory({ bind: fn } as never)).not.toThrow()
    expect(() => requireRepositoryGitWorkspaceFactory(null as never)).toThrow(
      new TypeError('Repository Git requires a complete workspace factory'),
    )
  })

  test('上传内容：内容收发的 6 个方法与工厂的 bind', () => {
    expect(() => requireWorkspaceUploadContent(methods(UPLOAD_CONTENT) as never)).not.toThrow()
    for (const missing of UPLOAD_CONTENT)
      expect(() =>
        requireWorkspaceUploadContent(without(UPLOAD_CONTENT, missing) as never),
      ).toThrow(new TypeError('Workspace uploads require a complete content receiver'))
    for (const value of [null, 'content', 7, { ...methods(UPLOAD_CONTENT), write: 'x' }])
      expect(() => requireWorkspaceUploadContent(value as never)).toThrow(
        new TypeError('Workspace uploads require a complete content receiver'),
      )
    expect(() => requireWorkspaceUploadContentFactory({ bind: fn } as never)).not.toThrow()
    expect(() => requireWorkspaceUploadContentFactory({} as never)).toThrow(
      new TypeError('Workspace uploads require a complete content factory'),
    )
  })

  // RFC-527: the exclude-profile factory check left with its selection (no caller); the participant check stays.
  test('排除配置与只读查询：参与者的 ensure 与 5 个查询方法', () => {
    expect(() => requireWorkspaceExcludeParticipant({ ensure: fn } as never)).not.toThrow()
    for (const participant of [null, {}, { ensure: 1 }])
      expect(() => requireWorkspaceExcludeParticipant(participant as never)).toThrow(
        new TypeError('Workspace exclude requires a complete profile participant'),
      )
    expect(() =>
      requireRepositoryWorkspaceReadQueries(methods(READ_QUERIES) as never),
    ).not.toThrow()
    for (const missing of READ_QUERIES)
      expect(() =>
        requireRepositoryWorkspaceReadQueries(without(READ_QUERIES, missing) as never),
      ).toThrow(new TypeError('Repository workspace reads require a complete query implementation'))
  })

  // RFC-527: the selection is required — an absent one no longer passes.
  test('冲突合并效果：没给就抛，7 个方法缺一就抛', () => {
    expect(() => requireConflictMergeWorkspaceEffects(undefined as never)).toThrow(
      new Error('conflict-merge-workspace-effects-incomplete'),
    )
    expect(() =>
      requireConflictMergeWorkspaceEffects(methods(MERGE_EFFECTS) as never),
    ).not.toThrow()
    for (const selected of [null, without(MERGE_EFFECTS, 'mergeHeadExists')])
      expect(() => requireConflictMergeWorkspaceEffects(selected as never)).toThrow(
        new Error('conflict-merge-workspace-effects-incomplete'),
      )
  })

  // RFC-527: the selection is required — an absent one no longer passes.
  test('候选效果工厂：没给就抛；操作宿主要四个操作，分步工厂要 acquire', () => {
    expect(() => requireRepositoryCandidateEffectsFactory(undefined as never)).toThrow(
      new Error('repository-candidate-effects-incomplete'),
    )
    const operations = methods(['derive', 'stage', 'commit', 'push'])
    expect(() => requireRepositoryCandidateEffectsFactory({ operations } as never)).not.toThrow()
    expect(() => requireRepositoryCandidateEffectsFactory({ acquire: fn } as never)).not.toThrow()
    for (const selected of [
      null,
      'x',
      { operations: null },
      { operations: methods(['derive', 'stage', 'commit']) },
      { acquire: 'x' },
    ])
      expect(() => requireRepositoryCandidateEffectsFactory(selected as never)).toThrow(
        new Error('repository-candidate-effects-incomplete'),
      )
  })
})
