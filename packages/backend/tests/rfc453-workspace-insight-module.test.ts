// RFC-453 — workspace-insight 一族归新模块 workspace-insight（RFC-294 W4 B / D 第十八步、E5）。
//
// 锁五件事：
// ① source-control 不 import workspace-insight。
//    旧文件不回来、没有人取旧路径，不再由本文件逐条查（RFC-735）：旧的顶层目录由 `architecture/rfc317-module-boundary.test.ts` 的
//    顶层名单盖住，没有人取的文件由「生产可达」盖住，取一个不存在的文件编译不过。
// ② 分析引擎的语法表与 shared 的扩展名表逐项相等，source-control 类索引遍历的判定 `langIdForPath(extname(name))` 与原来的
//    `resolveLang(name) !== null` 逐例等价（点文件、多点名、大小写、无扩展名）；resolveLang 落在 domain、不用 `node:path`，
//    取扩展名与原来的 posix `extname` 逐例相同。
// ③ `composeTaskWorkspaceInsight` 只接必填参数（缺依赖在类型层不可表达），结果冻结；合同的方法落到装配时给的那批对象上。
// ④ 深度索引端口每次现取索引缓存单例（清空后拿到新实例，与用例原来自己取单例同语义）。
// ⑤ 导读的成员门在路由里、配置读取之后紧挨触发调用，取消过同样两道门；时间线比较器经 task-execution `public/queries`、repo key 经 shared 可用。
// RFC-730：合同装配改接 task-execution 的洞察快照（它取代了代码工作区查询、工作树定位与调用图读模型）、runtime-management 的
// 系统运行时快照与 task-execution 的叙述运行；路由不再读任务 DTO，触发按任务 id。
// RFC-731：导读与上一次生成怎样结束存在数据库的一行里（必填的 `narrativeRecords`）；旧位置只在那一行没有导读时才读，不再写。
import { openApplicationWork } from './helpers/applicationWorkFixture'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { extname, join, posix, relative, resolve } from 'node:path'
import {
  canonicalRepoKeys,
  canonicalRepoKeysWire,
  LANG_ID_BY_EXTENSION,
  langIdForPath,
  type ChangeNarrative,
  type StructuralDiff,
} from '@agent-workflow/shared'
import {
  composeTaskWorkspaceInsight,
  createCallGraphIndexCache,
} from '@/modules/workspace-insight/composition'
import { composeStructuralDeepIndexing } from '@/modules/workspace-insight/composition/structuralDeepIndexing'
import { EXT_RESOLUTION, resolveLang } from '@/modules/workspace-insight/domain/lang/languages'
import { ScipIndexCache } from '@/modules/workspace-insight/infrastructure/deep/scipIndexCache'
import type { ChangeNarrativeRecords } from '@/modules/workspace-insight/application/ports/changeNarrativeRecords'
import type { ChangeNarrativeRecord } from '@/modules/workspace-insight/domain/changeNarrativeAttempt'
import type { CodeReviewArtifactStore } from '@/modules/workspace-insight/public/types'
import { compareNodeRunsForTimeline } from '@/modules/task-execution/public/queries'
import { compareNodeRunsForTimeline as declared } from '@/modules/task-execution/application/reviewRoundTiming'
import type { TaskInsightSnapshotQuery } from '@/modules/task-execution/public/types'
import type { RepositoryRevisionContentFactory } from '@/modules/source-control/public/participants'
import { cachedSourceUnit, importEdges, repoTsFiles } from './architecture/census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = resolve(import.meta.dir, '..', 'src')

function walk(dir: string): string[] {
  return repoTsFiles(dir)
}

/** 说明符解析到 `src/` 下的路径（不带扩展名）；包名等非本地说明符返回 null。 */
function targetOf(from: string, specifier: string): string | null {
  let target: string
  if (specifier.startsWith('@/')) target = specifier.slice(2)
  else if (specifier.startsWith('.')) {
    target = relative(SRC, resolve(from, '..', specifier))
      .split('\\')
      .join('/')
  } else return null
  return target.replace(/\.[cm]?tsx?$/, '')
}

function importsMatching(files: readonly string[], matches: (target: string) => boolean): string[] {
  return files.flatMap((path) => {
    const unit = cachedSourceUnit(path, REPO_ROOT)
    return [...new Set(importEdges(unit).map((edge) => edge.specifier))]
      .filter((specifier) => matches(targetOf(path, specifier) ?? ''))
      .map((specifier) => `${relative(SRC, path)} -> ${specifier}`)
  })
}
const isWorkspaceInsight = (target: string) => target.startsWith('modules/workspace-insight/')

describe('RFC-453 —— 引用', () => {
  test('source-control 不 import workspace-insight（只有 workspace-insight → source-control 是给出的边）', () => {
    expect(
      importsMatching(walk(join(SRC, 'modules', 'source-control')), isWorkspaceInsight),
    ).toEqual([])
  })
})

describe('RFC-453 —— 语言判定', () => {
  test('分析引擎的语法表与 shared 的扩展名表逐项相等', () => {
    expect(Object.keys(EXT_RESOLUTION).sort()).toEqual(Object.keys(LANG_ID_BY_EXTENSION).sort())
    for (const [ext, resolution] of Object.entries(EXT_RESOLUTION))
      expect([ext, resolution.lang as string]).toEqual([
        ext,
        LANG_ID_BY_EXTENSION[ext] ?? 'missing',
      ])
  })

  test('source-control 的判定与原来的 resolveLang 逐例等价', () => {
    const names = [
      'a.ts',
      'a.TS',
      'b.tsx',
      '.ts',
      '.py',
      '.foo.ts',
      'x.y.go',
      'Makefile',
      'a.',
      '...',
      'v.h',
      'w.hpp',
      'z.sc',
      'README.md',
      'archive.tar.gz',
    ]
    for (const name of names) {
      const before = resolveLang(name)
      const after = langIdForPath(extname(name))
      expect([name, after !== null]).toEqual([name, before !== null])
      if (before !== null) expect([name, after]).toEqual([name, before.lang])
    }
  })

  // 集中验证 R2 账本抓到 domain 文件 import `node:path`（domain 禁宿主路径模块）：resolveLang 改用纯字符串取扩展名，
  // 这里锁它与原来的 `posix.extname` 取法逐例相同（目录名带点、子目录点文件、尾随斜杠、`..`、大小写、多点名）。
  test('resolveLang 不用 node:path，取扩展名与原来的 posix extname 逐例相同', () => {
    const paths = [
      'src/a.ts',
      'src/A.TSX',
      'a.b/c',
      'dir.ts/README',
      'dir/.ts',
      '.cc',
      '..ts',
      'pkg/..',
      '..',
      '...',
      'x/a.',
      'src/a.ts/',
      'src/a.ts//',
      '/',
      '',
      'a/b.c.d.py',
      'lib/.foo.go',
      'v1.2/main',
      'Makefile',
    ]
    for (const path of paths)
      expect([path, resolveLang(path)]).toEqual([
        path,
        EXT_RESOLUTION[posix.extname(path).toLowerCase()] ?? null,
      ])
    // 负对照：至少一半用例真的解析到语言，另一半解析不到——两侧都有预言力。
    expect(paths.filter((path) => resolveLang(path) !== null).length).toBeGreaterThanOrEqual(6)
    expect(paths.filter((path) => resolveLang(path) === null).length).toBeGreaterThanOrEqual(6)
  })
})

/** `record`: what the task's row holds (absent: there is none). The legacy location always holds `narrative`. */
function fakeInputs(record: ChangeNarrativeRecord | null = null) {
  const calls: string[] = []
  const narrative = { inputDigest: 'd1' } as unknown as ChangeNarrative
  const tasks: TaskInsightSnapshotQuery = {
    async find(taskId) {
      calls.push(`tasks.find:${taskId}`)
      return null
    },
  }
  const artifacts: CodeReviewArtifactStore = {
    async readStructuralDiff(): Promise<StructuralDiff | null> {
      return null
    },
    async writeStructuralDiff() {},
    async readLegacyNarrative(taskId) {
      calls.push(`artifacts.readLegacyNarrative:${taskId}`)
      return narrative
    },
  }
  const notStarted = async (): Promise<never> => {
    throw new Error('no generation starts for an unknown task')
  }
  const narrativeRecords: ChangeNarrativeRecords = {
    async read(taskId) {
      calls.push(`narratives.read:${taskId}`)
      return record
    },
    async cancel(taskId) {
      calls.push(`narratives.cancel:${taskId}`)
      return null
    },
    claim: notStarted,
    finish: notStarted,
    interruptRunning: notStarted,
  }
  const content = {
    bind() {
      throw new Error('content is not reached for an unknown task')
    },
  } as unknown as RepositoryRevisionContentFactory
  const narrativeDeps = {
    runtimes: {
      async freeze(): Promise<never> {
        throw new Error('runtime is not reached for an unknown task')
      },
    },
    runner: {
      async run(): Promise<never> {
        throw new Error('the run is not reached for an unknown task')
      },
    },
    work: openApplicationWork(),
  }
  return {
    calls,
    narrative,
    input: {
      tasks,
      content,
      artifacts,
      callGraphIndex: createCallGraphIndexCache(),
      narrativeRecords,
      narrative: narrativeDeps,
    },
  }
}

describe('RFC-453 —— 合同装配', () => {
  test('缺依赖在类型层不可表达（RFC-359 W1-T1），结果冻结', () => {
    const { input } = fakeInputs()
    const complete: Parameters<typeof composeTaskWorkspaceInsight>[0] = input
    const { artifacts: _artifacts, ...withoutArtifacts } = complete
    const { tasks: _tasks, ...withoutTasks } = complete
    const { callGraphIndex: _callGraphIndex, ...withoutCallGraphIndex } = complete
    const { narrativeRecords: _narrativeRecords, ...withoutNarrativeRecords } = complete
    // @ts-expect-error the artifact store is required
    const missingArtifacts: Parameters<typeof composeTaskWorkspaceInsight>[0] = withoutArtifacts
    // RFC-730: the task insight snapshot (every view's one task read) is required.
    // @ts-expect-error the task insight snapshot is required
    const missingTasks: Parameters<typeof composeTaskWorkspaceInsight>[0] = withoutTasks
    // RFC-709: so is the host's call-graph index cache — the route never falls back to a cache of its own.
    // @ts-expect-error the call-graph index cache is required
    const missingIndex: Parameters<typeof composeTaskWorkspaceInsight>[0] = withoutCallGraphIndex
    // RFC-731: and the narrative records — a composition without them would have to keep the state in its own memory.
    // @ts-expect-error the narrative records are required
    const missingRecords: Parameters<typeof composeTaskWorkspaceInsight>[0] =
      withoutNarrativeRecords
    expect(
      [missingArtifacts, missingTasks, missingIndex, missingRecords].map(
        (value) => 'content' in value,
      ),
    ).toEqual([true, true, true, true])
    expect(Object.isFrozen(composeTaskWorkspaceInsight(complete))).toBe(true)
  })

  test('合同的方法落到装配时给的那批对象上', async () => {
    const { calls, narrative, input } = fakeInputs()
    const insight = composeTaskWorkspaceInsight(input)
    expect(await insight.changeNarrativeStatus('t-status')).toEqual({ status: 'ready', narrative })
    await expect(
      insight.triggerChangeNarrative('t-trigger', { runtimeName: null, defaultRuntime: null }),
    ).rejects.toMatchObject({ code: 'task-not-found' })
    await insight.cancelChangeNarrative('t-cancel')
    await expect(
      insight.structuralDiff('t-diff', 'task', undefined, { mode: 'baseline' }),
    ).rejects.toMatchObject({ code: 'task-not-found' })
    await expect(
      insight.fileContent('t-content', { path: 'a.ts', side: 'worktree' }),
    ).rejects.toMatchObject({ code: 'task-not-found' })
    await expect(
      insight.fileSymbols('t-symbols', { path: 'a.ts', side: 'worktree' }),
    ).rejects.toMatchObject({ code: 'task-not-found' })
    await expect(
      insight.codeIntel('t-intel', {
        path: 'a.ts',
        side: 'worktree',
        line: 1,
        col: 1,
        name: 'a',
        mode: 'baseline',
      }),
    ).rejects.toMatchObject({ code: 'task-not-found' })
    await expect(insight.callTargets('t-calls', 'a.ts#A.run')).rejects.toMatchObject({
      code: 'task-not-found',
    })
    // RFC-730: every view reads the one task insight snapshot. RFC-731: the narrative's status is the row's, then the
    // legacy location's while the row has no narrative; the trigger asks the row first; the cancel touches the row only.
    expect(calls).toEqual([
      'narratives.read:t-status',
      'artifacts.readLegacyNarrative:t-status',
      'narratives.read:t-trigger',
      'tasks.find:t-trigger',
      'narratives.cancel:t-cancel',
      'tasks.find:t-diff',
      'tasks.find:t-content',
      'tasks.find:t-symbols',
      'tasks.find:t-intel',
      'tasks.find:t-calls',
    ])
  })

  test('RFC-731：行里有导读就不碰旧位置；行里没有导读（上次失败）才读它', async () => {
    const stored = { inputDigest: 'd2' } as unknown as ChangeNarrative
    const done = fakeInputs({
      narrative: stored,
      attempt: { state: 'done', startedAt: 1, finishedAt: 2 },
    })
    expect(await composeTaskWorkspaceInsight(done.input).changeNarrativeStatus('t')).toEqual({
      status: 'ready',
      narrative: stored,
    })
    expect(done.calls).toEqual(['narratives.read:t'])

    const failed = fakeInputs({
      narrative: null,
      attempt: {
        state: 'failed',
        startedAt: 1,
        finishedAt: 2,
        failure: { code: 'narrative-run-failed', message: 'x' },
      },
    })
    expect(await composeTaskWorkspaceInsight(failed.input).changeNarrativeStatus('t')).toEqual({
      status: 'ready',
      narrative: failed.narrative,
      lastAttempt: { outcome: 'failed', code: 'narrative-run-failed', message: 'x', at: 2 },
    })
    expect(failed.calls).toEqual(['narratives.read:t', 'artifacts.readLegacyNarrative:t'])
  })
})

describe('RFC-453 —— 深度索引端口', () => {
  // RFC-547: the cache is built by the composition, not a module singleton.
  test('同一次组合共用一份索引缓存；两次组合各有各的', () => {
    const deep = composeStructuralDeepIndexing()
    const first = deep.indexCache()
    expect(first).toBeInstanceOf(ScipIndexCache)
    expect(deep.indexCache()).toBe(first)
    expect(composeStructuralDeepIndexing().indexCache()).not.toBe(first)
  })
})

describe('RFC-453 —— 路由与新入口', () => {
  // RFC-588: the change narrative endpoints moved with the other workspace-insight endpoints into this module's binding.
  const route = readFileSync(
    join(SRC, 'modules', 'workspace-insight', 'inbound', 'http', 'taskWorkspaceInsightRoutes.ts'),
    'utf8',
  )

  test('导读的成员门在配置读取之后、紧挨触发调用', () => {
    // RFC-730: the trigger takes the task id (the use case reads the task as its insight snapshot); no task DTO read.
    expect(route).toMatch(
      /const narrativeCfg = await deps\.configuration\.read\(\)\n\s*await changeNarrativeAccess\.requireMember\(requestPrincipalOf<Actor>\(c\), id\)\n\s*const state = await workspaceInsight\.triggerChangeNarrative\(id, \{/,
    )
    expect(route).not.toContain('operations.get(')
  })

  test('RFC-731：取消导读与生成过同样两道门，紧挨取消调用', () => {
    expect(route).toMatch(
      /await operations\.requireOperator\(requestPrincipalOf<Actor>\(c\), id\)\n\s*await changeNarrativeAccess\.requireMember\(requestPrincipalOf<Actor>\(c\), id\)\n\s*await workspaceInsight\.cancelChangeNarrative\(id\)\n/,
    )
  })

  test('时间线比较器经 task-execution public/queries；repo key 经 shared', () => {
    expect(compareNodeRunsForTimeline).toBe(declared)
    const a = { id: 'a', seq: 2, startedAt: 10 }
    const b = { id: 'b', seq: 1, startedAt: 5, reviewRoundStartedAt: 20 }
    expect([b, a].sort(compareNodeRunsForTimeline).map((run) => run.id)).toEqual(['a', 'b'])
    const repos = [{ mountPath: '' }, { mountPath: 'apps/web' }]
    expect(canonicalRepoKeys(repos)).toEqual(['', 'apps/web'])
    expect(canonicalRepoKeysWire(repos)).toEqual(['.', 'apps/web'])
  })
})
