import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { isCapabilityFamilyFile } from './architecture/capabilityFamilies'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const BACKEND_SRC = resolve(import.meta.dir, '..', 'src')
const SHARED_SRC = resolve(import.meta.dir, '..', '..', 'shared', 'src')
const FRONTEND_SRC = resolve(import.meta.dir, '..', '..', 'frontend', 'src')

function sourceFiles(root: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(root)) {
    const path = join(root, entry)
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path))
    else if (/\.(?:ts|tsx)$/.test(entry)) out.push(path)
  }
  return out
}

describe('RFC-308 hard-cut source inventory', () => {
  test('production has no legacy workspace or gitignore preset consumer', () => {
    const source = [
      ...sourceFiles(BACKEND_SRC),
      ...sourceFiles(SHARED_SRC),
      ...sourceFiles(FRONTEND_SRC),
    ]
      .map((path) => readFileSync(path, 'utf8'))
      .join('\n')
    const forbidden = [
      ['.', 'aw', '-run'].join(''),
      ['.', 'agent', '-inputs'].join(''),
      ['.', 'agent-workflow', '-inputs'].join(''),
      ['__', 'fusion', '__'].join(''),
      ['gitignore', 'Commit'].join(''),
      ['gitignore', '_commit'].join(''),
      ['commit', 'GitignorePreset'].join(''),
      ['repoGroup', 'Gitignore'].join(''),
    ]
    for (const token of forbidden) expect(source.includes(token), token).toBe(false)
  }, 20_000)

  test('the surviving publication consumer delegates candidate selection to source-control', () => {
    // RFC-310 PR-10 T104/T105：code-capability 的 gitAdapter 随 writer 删除，
    // 「双消费者」收缩为一个（普通任务 commit/push）。code-capability 只剩读
    // 面，因此对它的断言从「经 public/participants 委托」变为**零 source-
    // control / task-execution 依赖**——比原断言更强的收缩证明。
    // RFC-475：普通任务 commit/push 的 git 一半是 source-control 自己的 workspace change publication
    // （提交 binder 仍是这个 RFC-308 participant），task-execution 的提交记账只经 public/participants 取它。
    const sourceControl = join(BACKEND_SRC, 'modules', 'source-control')
    const ordinary = readFileSync(
      join(sourceControl, 'application', 'workspaceChangePublication.ts'),
      'utf8',
    )
    // RFC-725: the publication binder moved from composition into application.
    const binder = readFileSync(
      join(sourceControl, 'application', 'workspaceChangePublicationBinding.ts'),
      'utf8',
    )
    const consumer = readFileSync(
      join(BACKEND_SRC, 'modules', 'task-execution', 'infrastructure', 'commitPushAttempt.ts'),
      'utf8',
    )
    expect(binder).toContain('commits: bindRepositoryCommitParticipant')
    expect(ordinary).toContain('.prepare()')
    expect(ordinary).toContain('.publish(')
    expect(consumer).toContain('bindWorkspaceChangePublication')
    // RFC-732: code-capability is two families of development-automation now; the module itself may use source-control.
    const families = sourceFiles(join(BACKEND_SRC, 'modules', 'development-automation')).filter(
      (path) => isCapabilityFamilyFile(relative(REPO_ROOT, path).replaceAll('\\', '/')),
    )
    expect(families.length).toBeGreaterThanOrEqual(50)
    const codeCapability = families.map((path) => readFileSync(path, 'utf8')).join('\n')
    expect(codeCapability).not.toMatch(/modules\/(?:source-control|task-execution)\//)
    expect(consumer).not.toMatch(
      /modules\/source-control\/(?:application|domain|infrastructure|composition)/,
    )
    // 原断言逐条禁止 code-capability 自己跑 git 动词（add/commit/push/
    // update-ref）；T105 后该模块整体无 git 调用，一条正则覆盖全部。
    expect(codeCapability).not.toMatch(/runGit|\[\s*'(?:add|commit|push|update-ref)'/)
  }, 20_000)
})
