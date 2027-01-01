// RFC-475 — 自动提交推送按 owner 拆开：git 发布归 source-control、提交行记账归 task-execution（RFC-294 W9-D 第二十二步）。
//
// 锁五件事：
// ① 旧文件不回来、没有人取旧路径，不再由本文件逐条查（RFC-735）：旧的顶层目录由 `architecture/rfc317-module-boundary.test.ts` 的
//    顶层名单盖住，没有人取的文件由「生产可达」盖住，取一个不存在的文件编译不过；workflow 的路径过滤由 `ci-workflow-path-filters` 查，
//    文档的相对链接由 CI 的链接检查查。
// ② 同 ①：`R1` 由架构报告全仓判定。
// ③ 方向：source-control 的发布用例、binder、合同与 domain 不取 task-execution；task-execution 的提交记账只经 source-control `public/` 取发布
//    （带负对照）。
// ④ 合同：`public/participants` 转出 binder、`public/types` 只转出有人取的那一个合同类型（RFC-735：其余经公开面没有读者的合同类型
//    不再转出）；public surface 偏差判据对新合同不报任何一条（带负对照）；
//    模块根 `composition.ts` 转出的提交 binder 与 `application/repositoryCommitParticipant.ts`（RFC-622 起从组合层迁入）的是同一函数，`classifyRepositoryPushFailure` 不再经
//    composition 转出。
// ⑤ 记账与转手：`commitPushBinding` 取 `infrastructure/commitPushAttempt` 与 `domain/commitAgent`；task-execution `public/queries` 不再转出
//    `repositoryPublicationOrdinal`；`util/git` 的两个子仓列表函数在样例上给出原来的结果。
// 行为由既有 commit-push 用例覆盖（都改走新位置）：`commit-push-runner`、RFC-210 子仓三个、`rfc370-repository-git-workspace`、
// `rfc098-commitpush-nonblocking`、`rfc205-git-credential`、`scheduler-commit-push`、`commit-push-core`、`commit-push-output-lang-directive`。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { backendUnits, packageSrcUnits, sourceUnit } from './architecture/census'
import { BACKEND_PREFIX, publicSurfaceViolations } from './architecture/rfc294Gates'
import * as sourceControlComposition from '@/modules/source-control/composition'
import { bindRepositoryCommitParticipant } from '@/modules/source-control/application/repositoryCommitParticipant'
// RFC-725: the publication binder moved from `composition/workspaceChangePublication.ts` to application
// (`workspaceChangePublicationBinding.ts`; the public surface resolves to no composition or infrastructure).
import { bindWorkspaceChangePublication } from '@/modules/source-control/application/workspaceChangePublicationBinding'
import * as sourceControlParticipants from '@/modules/source-control/public/participants'
import { bottomUp, usableSubmodules } from '@/modules/source-control/domain/gitRepositoryModel'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = resolve(import.meta.dir, '..', 'src')
const SC = 'modules/source-control/'
const TE = 'modules/task-execution/'
/** The source-control half: the publication use case, its contract, its binders and the moved pure judgements. */
const SOURCE_CONTROL_FILES = [
  SC + 'application/workspaceChangePublication.ts',
  SC + 'application/ports/workspaceChangePublication.ts',
  SC + 'application/workspaceChangePublicationBinding.ts',
  SC + 'application/repositoryCommitParticipant.ts',
  SC + 'domain/repositoryPushFailure.ts',
  SC + 'domain/stagedChangeSummary.ts',
] as const
const ATTEMPT = TE + 'infrastructure/commitPushAttempt.ts'
const read = (path: string) => readFileSync(join(SRC, path), 'utf8')

/** Every module specifier a file references: static (incl. empty `import {}`), side-effect, re-export, type, dynamic, require. */
const specifiersIn = (text: string) =>
  ts.preProcessFile(text, true, true).importedFiles.map((file) => file.fileName)

/** The module specifier the import that binds `name` comes from (or null). */
function sourceOfName(path: string, text: string, name: string): string | null {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue
    const named = statement.importClause?.namedBindings
    if (named !== undefined && ts.isNamedImports(named))
      if (named.elements.some((element) => element.name.text === name))
        return statement.moduleSpecifier.text
  }
  return null
}

/** Names a file re-exports (`export { … } from` / `export type { … } from`) from `from`, sorted. */
function reExportedNamesFrom(path: string, text: string, from: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  return source.statements
    .flatMap((statement) =>
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === from &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
        ? statement.exportClause.elements.map((element) => element.name.text)
        : [],
    )
    .sort()
}

/** Module specifiers of a file that leave the module through anything but another context's exact `public/` entry. */
function crossContextInternals(path: string, text: string, ownContext: string): string[] {
  return specifiersIn(text).filter((specifier) => {
    const match = /^@\/modules\/([a-z-]+)\/(.+)$/.exec(specifier)
    if (match === null || match[1] === ownContext) return false
    return !/^public\/(?:commands|queries|participants|events|operations|types)$/.test(match[2]!)
  })
}

describe('RFC-475 —— R1 销账与方向', () => {
  test('source-control 一半不取 task-execution，task-execution 记账只经 source-control public 取发布', () => {
    for (const path of SOURCE_CONTROL_FILES)
      expect([
        path,
        specifiersIn(read(path)).filter((specifier) =>
          specifier.startsWith('@/modules/task-execution'),
        ),
      ]).toEqual([path, []])
    expect(crossContextInternals(ATTEMPT, read(ATTEMPT), 'task-execution')).toEqual([])
    // Positive control: the attempt does publish through the source-control public participant.
    expect(sourceOfName(ATTEMPT, read(ATTEMPT), 'bindWorkspaceChangePublication')).toBe(
      '@/modules/source-control/public/participants',
    )
    // Negative control: a deep import of the use case or the binder is reported.
    expect(
      crossContextInternals(
        ATTEMPT,
        [
          "import { publishWorkspaceChanges } from '@/modules/source-control/application/workspaceChangePublication'",
          "import { bindRepositoryCommitParticipant } from '@/modules/source-control/composition'",
          "import type { RepositoryPublicationTransport } from '@/modules/source-control/public/types'",
        ].join('\n'),
        'task-execution',
      ),
    ).toEqual([
      '@/modules/source-control/application/workspaceChangePublication',
      '@/modules/source-control/composition',
    ])
  })
})

describe('RFC-475 —— source-control 的发布合同', () => {
  const CONTRACT = '../application/ports/workspaceChangePublication'

  test('public 入口转出 binder 与外面取的合同类型', () => {
    expect(
      reExportedNamesFrom(
        SC + 'public/participants.ts',
        read(SC + 'public/participants.ts'),
        CONTRACT,
      ),
    ).toEqual([])
    expect(sourceControlParticipants.bindWorkspaceChangePublication).toBe(
      bindWorkspaceChangePublication,
    )
    // The sub-workspace binder's only outside consumer was the retired runner's submodule stage.
    expect('bindRepositoryGitSubworkspace' in sourceControlParticipants).toBe(false)
    expect(
      reExportedNamesFrom(SC + 'public/types.ts', read(SC + 'public/types.ts'), CONTRACT),
    ).toEqual(['InterruptedCommit', 'WorkspaceChangeMessage'])
  })

  test('public surface 偏差判据对新合同不报任何一条', () => {
    // The judgement records each declaration under the first public root that reaches it. With fewer
    // roots ahead of the new ones (only source-control's own, plus the shared types they name), any
    // finding the whole corpus would record under a new root is recorded under it here too, so an
    // empty result on this corpus is at least as strict — and it parses ~1/10 of the files.
    const units = [
      ...backendUnits(REPO_ROOT).filter((unit) => unit.path.startsWith(BACKEND_PREFIX + SC)),
      ...packageSrcUnits(REPO_ROOT, 'shared'),
    ]
    const NEW = /WorkspaceChange|WorkspaceWrite|RepositoryPublicationLog|workspaceChangePublication/
    const findings = publicSurfaceViolations(units)
    expect(findings.filter((line) => NEW.test(line))).toEqual([])
    // RFC-648: source-control's public surface has no deviation left, so the whole result is empty.
    expect(findings).toEqual([])
    // Positive control: the corpus does reach source-control's public roots — a fabricated open member appended to its
    // real public/types.ts is reported under that root.
    const scTypes = BACKEND_PREFIX + SC + 'public/types.ts'
    const reached = units.map((unit) =>
      unit.path === scTypes
        ? sourceUnit(
            unit.path,
            unit.source.text + '\nexport interface ReachProbe { readonly x: unknown }\n',
          )
        : unit,
    )
    expect(units.some((unit) => unit.path === scTypes)).toBe(true)
    expect(publicSurfaceViolations(reached)).toEqual([
      'modules/source-control/public/types.ts#ReachProbe: unsafe/open type UnknownKeyword',
    ])
    // Negative control: the same judgement reports a function-typed property and a platform persistence handle
    // (RFC-604: the platform logger itself is a designated contract interface, so it is no longer the probe).
    const probe = [
      sourceUnit(
        BACKEND_PREFIX + 'modules/probe/public/types.ts',
        [
          "import type { PersistenceTx } from '@/platform/persistence/persistenceDb'",
          'export interface WorkspaceChangeProbe {',
          '  readonly acquire: () => Promise<() => void>',
          '  readonly tx: PersistenceTx',
          '}',
        ].join('\n'),
      ),
    ]
    expect(publicSurfaceViolations(probe)).toEqual([
      'modules/probe/public/types.ts#WorkspaceChangeProbe: forbidden type import @/platform/persistence/persistenceDb#PersistenceTx',
      'modules/probe/public/types.ts#WorkspaceChangeProbe: unsafe/open type FunctionType',
    ])
  }, 120_000)

  // RFC-725: the commit binder (an RFC-308 path binder with no reader outside the module) left the module root too; the
  // publication binds it inside the module.
  test('模块根不再转出提交 binder，推送失败分类不再经 composition 转出', () => {
    expect('bindRepositoryCommitParticipant' in sourceControlComposition).toBe(false)
    expect(typeof bindRepositoryCommitParticipant).toBe('function')
    expect('classifyRepositoryPushFailure' in sourceControlComposition).toBe(false)
    expect(read(SC + 'composition.ts')).not.toContain(
      'export function bindRepositoryCommitParticipant',
    )
  })
})

describe('RFC-475 —— task-execution 的记账与转手', () => {
  test('commitPushBinding 取 infrastructure/commitPushAttempt 与 domain/commitAgent', () => {
    const path = TE + 'composition/commitPushBinding.ts'
    const binding = read(path)
    expect(sourceOfName(path, binding, 'runCommitPush')).toBe('../infrastructure/commitPushAttempt')
    for (const name of [
      'buildCommitAgent',
      'buildCommitMessagePrompt',
      'buildRepairPrompt',
      'COMMIT_MESSAGE_PORT',
      'commitPushNodeId',
    ])
      expect([name, sourceOfName(path, binding, name)]).toEqual([name, '../domain/commitAgent'])
    expect(
      specifiersIn(binding).filter((specifier) => specifier.startsWith('@/services/')),
    ).toEqual([])
  })

  test('public/queries 不再转出 repositoryPublicationOrdinal（唯一的模块外消费方已退役）', () => {
    expect(read(TE + 'public/queries.ts')).not.toMatch(/\brepositoryPublicationOrdinal\b/)
    // Positive control: the attempt takes it from domain inside the module.
    expect(sourceOfName(ATTEMPT, read(ATTEMPT), 'repositoryPublicationOrdinal')).toBe(
      '../domain/repositoryExecutionIdentity',
    )
  })

  test('util/git 的两个子仓列表函数给出原来的结果', () => {
    const entries = [
      { path: 'a', headSha: '1', flag: ' ' as const, pathDepth: 1 },
      { path: 'a/b/c', headSha: '2', flag: '+' as const, pathDepth: 3 },
      { path: 'gone', headSha: '3', flag: '-' as const, pathDepth: 1 },
      { path: 'a/b', headSha: '4', flag: 'U' as const, pathDepth: 2 },
      { path: 'z', headSha: '5', flag: ' ' as const, pathDepth: 1 },
    ]
    expect(usableSubmodules(entries).map((entry) => entry.path)).toEqual(['a', 'a/b/c', 'a/b', 'z'])
    // Deepest first; equal depth by path, descending — the order the parent's gitlink bumps need.
    expect(bottomUp(usableSubmodules(entries)).map((entry) => entry.path)).toEqual([
      'a/b/c',
      'a/b',
      'z',
      'a',
    ])
    expect(entries.map((entry) => entry.path)).toEqual(['a', 'a/b/c', 'gone', 'a/b', 'z'])
  })
})
