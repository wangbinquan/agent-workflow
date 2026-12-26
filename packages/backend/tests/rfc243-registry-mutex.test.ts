// RFC-243 §7.2 — `.git/worktrees` 注册表互斥（实现门 P1-4 落地锁）。
//
// Locks in:
//   1. withWorktreeRegistryLock 对同一 common git dir 串行（互斥时序断言），
//      不同 repo 不互相阻塞；linked worktree 与根 repo 收敛到同一把锁。
//   2. 并发压力：8 路并发 createIsolatedWorktree 打同一 repo 的注册表全部
//      成功注册（2026-07-27 半初始化 commondir 事故的反例形态）。
//   3. 生产代码里每一条 `git worktree …` 都在锁内——列出也算：git 每次都读遍全部
//      注册项，碰上别人删到一半的那一项就整条失败。带工作分支的任务那条路当初没接入，
//      这条规则按语法树找，不再数个数。
//   4. 别的任务正在删工作树时，带工作分支的任务等它删完，不报错。
//   5. `git fetch` 也读遍全部注册项，但要联网，不能占着锁：撞上时等删除做完再取一次。
//      每一处 fetch 都走 besideWorktrees，漏一处就红。
import { resolveSubmoduleParams } from '@/modules/source-control/infrastructure/local/submoduleParams'
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import {
  besideWorktrees,
  createIsolatedWorktree,
  createWorktree,
  runGitBesideWorktrees,
  snapshotFullState,
  withWorktreeRegistryLock,
} from '../src/modules/source-control/infrastructure/local/gitRepository'
import { platformPublicationSession } from '../src/modules/source-control/infrastructure/crewstation/taskImageRepositoryEffects'
import { createFileEmployeeCaseWorkspaceEffectsFactory } from '../src/modules/source-control/infrastructure/local/fileEmployeeCaseWorkspaceEffects'
import { createFileRepositoryCandidateEffectsFactory } from '../src/modules/source-control/infrastructure/local/fileRepositoryCandidateEffects'
import { runGit, type GitRunResult } from '../src/platform/execution/local/gitProcess'

async function initRepo(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true })
  await runGit(dir, ['init', '-b', 'main'])
  await runGit(dir, ['config', 'user.email', 't@t.test'])
  await runGit(dir, ['config', 'user.name', 't'])
  writeFileSync(join(dir, 'README.md'), '# r\n')
  await runGit(dir, ['add', '.'])
  await runGit(dir, ['commit', '-m', 'init'])
}

describe('RFC-243 §7.2 — worktree registry mutex', () => {
  test('same common dir serializes; different repos run independently', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aw-rfc243-lock-'))
    try {
      const repoA = join(tmp, 'a')
      const repoB = join(tmp, 'b')
      await initRepo(repoA)
      await initRepo(repoB)
      const order: string[] = []
      let markFirstEntered = () => {}
      const firstEntered = new Promise<void>((resolve) => {
        markFirstEntered = resolve
      })
      let releaseFirst = () => {}
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      const first = withWorktreeRegistryLock(repoA, async () => {
        order.push('a1-start')
        markFirstEntered()
        await firstGate
        order.push('a1-end')
      })
      await firstEntered
      const second = withWorktreeRegistryLock(repoA, async () => {
        order.push('a2')
      })
      // 不同 repo 不被 A 的持锁阻塞。
      await withWorktreeRegistryLock(repoB, async () => {
        order.push('b1')
      })
      expect(order).toEqual(['a1-start', 'b1'])
      releaseFirst()
      await first
      await second
      expect(order).toEqual(['a1-start', 'b1', 'a1-end', 'a2'])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('并发 8 路 iso worktree add 打同一注册表：全部成功注册', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aw-rfc243-stress-'))
    try {
      const repo = join(tmp, 'repo')
      await initRepo(repo)
      const base = await snapshotFullState(repo)
      const head = (await runGit(repo, ['rev-parse', 'HEAD'])).stdout.trim()
      await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          createIsolatedWorktree({
            resolveSubmoduleParams,
            repoPath: repo,
            isoPath: join(tmp, `iso-${i}`),
            baseSnapshotCommit: base,
            taskBaseHead: head,
          }),
        ),
      )
      const list = (await runGit(repo, ['worktree', 'list', '--porcelain'])).stdout
      for (let i = 0; i < 8; i++) expect(list).toContain(`iso-${i}`)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 30000)

  test('每一条 git worktree 命令都在锁内', () => {
    const outside: string[] = []
    let commands = 0
    for (const file of productionFiles()) {
      const found = registryCommands(file.name, readFileSync(file.path, 'utf8'))
      commands += found.length
      outside.push(...found.filter((command) => !command.locked).map((command) => command.at))
    }
    // The commands the rule is about are found at all.
    expect(commands).toBeGreaterThan(10)
    expect([...new Set(outside)].sort()).toEqual([
      // A restore rebuilds and parks worktrees while the daemon starts: no task runs yet.
      'modules/task-execution/infrastructure/local/worktreeArchive.ts: parkRestoredWorktrees',
      'modules/task-execution/infrastructure/local/worktreeArchive.ts: reconstructWorktreeRows',
    ])
  })

  test('规则分得清锁内与锁外', () => {
    const judged = (text: string) =>
      registryCommands('probe.ts', text).map((command) => command.locked)
    const lock = 'withWorktreeRegistryLock'
    // Named in the call, under the lock and not.
    expect(judged(`${lock}(repo, () => runGit(repo, ['worktree', 'prune']))`)).toEqual([true])
    expect(judged(`runGit(repo, ['worktree', 'prune'])`)).toEqual([false])
    expect(judged(`runGit(repo, ['-C', other, 'worktree', 'prune'])`)).toEqual([false])
    // A helper of the file counts when all it does is run its argument under the lock of its repository.
    const list = "function f() { helper(repo, ['worktree', 'list']) }"
    const helper = (body: string) => `function helper(path, args) { ${body} } ${list}`
    expect(judged(helper(`return ${lock}(path, () => runGit(path, args))`))).toEqual([true])
    expect(judged(helper(`return runGit(path, args)`))).toEqual([false])
    expect(judged(helper(`return ${lock}(args.join(' '), () => runGit(path, args))`))).toEqual([
      false,
    ])
    // The lock of another path covers nothing.
    expect(judged(`${lock}(fresh, () => runGit(repo, ['worktree', 'add', fresh]))`)).toEqual([
      false,
    ])
    // A lock taken beside the command does not cover it.
    expect(
      judged(
        `async function f() { await ${lock}(repo, work); await runGit(repo, ['worktree', 'list']) }`,
      ),
    ).toEqual([false])
    // The arguments kept in a variable first.
    const kept =
      "const args = force ? ['worktree', 'remove', '--force', p] : ['worktree', 'remove', p]; args.push('x')"
    expect(
      judged(`function f() { ${kept}; return ${lock}(repo, () => runGit(repo, args)) }`),
    ).toEqual([true, true])
    expect(judged(`function f() { ${kept}; return runGit(repo, args) }`)).toEqual([false, false])
    // An inner function whose callers hold the lock, all of them or not.
    const inner = "async function inner() { await runGit(repo, ['worktree', 'list']) }"
    expect(judged(`${inner} function a() { return ${lock}(repo, () => inner()) }`)).toEqual([true])
    expect(
      judged(
        `${inner} function a() { return ${lock}(repo, inner) } function b() { return inner() }`,
      ),
    ).toEqual([false])
    expect(judged(`export ${inner} function a() { ${lock}(repo, () => inner()) }`)).toEqual([false])
    expect(judged(inner)).toEqual([false])
    // Words that are no git command.
    expect(judged(`const kinds = ['worktree', 'baseline']`)).toEqual([])
  })

  test('工作树自己的设置按文件名读写，不用 git config --worktree', () => {
    // With `--worktree` git reads every registration as well, once per started task: "bind worktree excludes: fatal:
    // Invalid path '…/.git/worktrees/<the worktree of another task>'".
    const using = productionFiles()
      .filter((file) => readFileSync(file.path, 'utf8').includes("'--worktree'"))
      .map((file) => file.name)
    // An employee's action works in a clone of its own.
    expect(using).toEqual(['modules/source-control/application/agentWorkspaceGitControl.ts'])
  })

  test('别的任务正在删工作树时，带工作分支的任务等它删完', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aw-rfc243-removal-'))
    let removal: Promise<void> | undefined
    try {
      const repo = join(tmp, 'repo')
      await initRepo(repo)
      const neighbour = join(tmp, 'neighbour')
      await runGit(repo, ['worktree', 'add', '--detach', neighbour, 'HEAD'])
      const registration = join(repo, '.git', 'worktrees', 'neighbour', 'commondir')
      const whole = readFileSync(registration, 'utf8')
      const created = await createWorktree({
        resolveSubmoduleParams,
        repoPath: repo,
        appHome: join(tmp, 'home'),
        taskId: 'on-a-branch',
        workingBranch: 'feature/x',
        lifecycleHook: async (event) => {
          // The next commands of the launch list and add worktrees.
          if (event.stage !== 'working-branch-prepared-before-cas') return
          const halfGone = Promise.withResolvers<void>()
          removal = withWorktreeRegistryLock(repo, async () => {
            // What the neighbour's registration names is gone: the state between two of git's own steps.
            writeFileSync(registration, '../gone/../..\n')
            halfGone.resolve()
            await Bun.sleep(300)
            writeFileSync(registration, whole)
          })
          await halfGone.promise
          expect((await runGit(repo, ['worktree', 'list'])).exitCode).not.toBe(0)
        },
      })
      expect(created.branch).toBe('feature/x')
      const list = (await runGit(repo, ['worktree', 'list', '--porcelain'])).stdout
      expect(list).toContain('branch refs/heads/feature/x')
    } finally {
      await removal
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 30000)
})

describe('git fetch beside the removal of a worktree', () => {
  const answer = (exitCode: number, stderr = ''): GitRunResult => ({ stdout: '', stderr, exitCode })
  /** The sentences git has for it, and what it says after them. */
  const cutShort = [
    "fatal: Invalid path '/m/.git/worktrees/gone': No such file or directory\nerror: /src did not send all necessary objects",
    'fatal: failed to read .git/worktrees/gone/commondir: Undefined error: 0',
    "fatal: Invalid path 'C:\\m\\.git\\worktrees\\gone': No such file or directory",
    // git 2.38 to 2.43, while a worktree is being added (measured with 2.39.5: 60 of 437 fetches beside three loops).
    'fatal: bad object worktrees/gone/HEAD\nerror: /src did not send all necessary objects',
  ]
  const scripted = (answers: readonly GitRunResult[]) => {
    const asked: { args: string[]; options: unknown }[] = []
    const git = besideWorktrees(async (repoPath: string, args: string[], options?: object) => {
      asked.push({ args, options })
      if (asked.length === 2) {
        // It goes to the network again, so by now nobody may hold the lock, its caller included.
        const free = await Promise.race([
          withWorktreeRegistryLock(repoPath, async () => true),
          Bun.sleep(2_000).then(() => false),
        ])
        if (!free) return answer(98, 'asked again under the lock')
      }
      return answers[asked.length - 1] ?? answer(99, 'asked too often')
    })
    return { asked, git }
  }

  test('a fetch that a removal cut short runs once more, and not before the removal is over', async () => {
    for (const stderr of cutShort) {
      const repo = join(tmpdir(), 'aw-rfc243-no-repository')
      const { asked, git } = scripted([answer(1, stderr), answer(0)])
      const holding = Promise.withResolvers<void>()
      const removed = Promise.withResolvers<void>()
      const removal = withWorktreeRegistryLock(repo, () => {
        holding.resolve()
        return removed.promise
      })
      // Only now is the removal under way. Before it queues, the lock asks git once for the common directory of a new
      // path; a fetch started in that time may be through first (main CI run 51900679076).
      await holding.promise
      try {
        // The credentials, the time limit and the way to stop it travel in the options.
        const options = { timeoutMs: 1_000 }
        const fetched = git(repo, ['-c', 'x=y', 'fetch', '--all'], options)
        await Bun.sleep(20)
        expect(asked).toHaveLength(1)
        removed.resolve()
        expect(await fetched).toEqual(answer(0))
        expect(asked.map(({ args }) => args)).toEqual([
          ['-c', 'x=y', 'fetch', '--all'],
          ['-c', 'x=y', 'fetch', '--all'],
        ])
        for (const each of asked) expect(each.options).toBe(options)
      } finally {
        // The case after this one waits for the same lock.
        removed.resolve()
        await removal
      }
    }
  })

  test('nothing else is run twice', async () => {
    const repo = join(tmpdir(), 'aw-rfc243-no-repository')
    const once = async (args: string[], first: GitRunResult) => {
      const { asked, git } = scripted([first])
      expect(await git(repo, args)).toEqual(first)
      expect(asked).toHaveLength(1)
    }
    await once(['fetch', '--all'], answer(0))
    await once(['fetch', '--all'], answer(0, cutShort[0]))
    await once(['fetch', '--all'], answer(128, 'fatal: unable to access: Could not resolve host'))
    await once(['fetch', '--all'], answer(128, "fatal: '/gone/worktrees' does not appear to be a"))
    await once(['push', 'origin', 'main'], answer(1, cutShort[0]))
    // A registration that stays broken: the second answer is the answer.
    const { asked, git } = scripted([answer(1, cutShort[0]), answer(1, cutShort[1])])
    expect(await git(repo, ['fetch', '--all'])).toEqual(answer(1, cutShort[1]))
    expect(asked).toHaveLength(2)
  })

  // Every way a fetch of the product takes on this machine and in a task image, with the real git.
  test('each of the ways a fetch takes outlives a removal', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aw-rfc243-fetch-'))
    try {
      const source = join(tmp, 'source')
      const mirror = join(tmp, 'mirror')
      await initRepo(source)
      await runGit(tmp, ['clone', '-q', source, mirror])
      await runGit(mirror, ['worktree', 'add', '--detach', join(tmp, 'neighbour'), 'HEAD'])
      const registration = join(mirror, '.git', 'worktrees', 'neighbour', 'commondir')
      const whole = readFileSync(registration, 'utf8')
      const literal = (value: string) => ({ kind: 'literal' as const, value })
      const effects = await createFileEmployeeCaseWorkspaceEffectsFactory().acquire()
      const session = await createFileRepositoryCandidateEffectsFactory().acquire({
        baselineReference: mirror,
        overlayReference: source,
      })
      const candidate = await session.createWorkspace()
      expect((await candidate.cloneBaseline()).exitCode).toBe(0)
      const ways: Record<string, (commit: string) => Promise<{ exitCode: number }>> = {
        'local git': () => runGitBesideWorktrees(mirror, ['fetch', '--all', '--prune', '--tags']),
        'a publication from a task image': () =>
          platformPublicationSession(source).runNetwork(mirror as never, ['fetch', source, 'main']),
        'the workspace of a case': (commit) =>
          Promise.resolve(
            effects.runGit(mirror, ['fetch', '--quiet', source, commit].map(literal)),
          ),
        'a candidate commit': async () => {
          const author = ['-c', 'user.name=t', '-c', 'user.email=t@t.test']
          await candidate.run([...author, 'commit', '--allow-empty', '-q', '-m', 'candidate'])
          const commitSha = (await candidate.run(['rev-parse', 'HEAD'])).stdout.trim()
          return candidate.importCommitToBaseline({ commitSha, localRef: 'refs/aw/candidate' })
        },
      }
      for (const [way, fetch] of Object.entries(ways)) {
        // Without a new commit there may be nothing to check, and nothing would go wrong.
        await runGit(source, ['commit', '--allow-empty', '-q', '-m', way])
        const commit = (await runGit(source, ['rev-parse', 'HEAD'])).stdout.trim()
        const halfGone = Promise.withResolvers<void>()
        const removal = withWorktreeRegistryLock(mirror, async () => {
          writeFileSync(registration, '../gone/../..\n')
          halfGone.resolve()
          await Bun.sleep(700)
          writeFileSync(registration, whole)
        })
        await halfGone.promise
        const fetched = await fetch(commit)
        await removal
        expect(`${way}: ${fetched.exitCode}`).toBe(`${way}: 0`)
      }
      candidate.close()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 60000)

  test('every fetch of the product goes through it', () => {
    const found: string[] = []
    for (const file of productionFiles())
      for (const by of fetchCommands(file.name, readFileSync(file.path, 'utf8')))
        found.push(`${file.name.replace('modules/source-control/', '')}: ${by}`)
    expect(found.sort()).toEqual([
      // The three below are given their git: the session of a publication, the workspace of a case.
      'application/deliverCandidate.ts: networkRunGit',
      'application/employeeCaseWorkspace.ts: opened.session.runNetwork',
      'application/employeeCaseWorkspace.ts: scope.runGit',
      'application/employeeCaseWorkspace.ts: scope.runGit',
      'application/workspaceChangePublication.ts: session.runNetwork',
      // A scratch repository of its own, without worktrees.
      'infrastructure/crewstation/repositoryRemoteVolume.ts: runGit',
      'infrastructure/local/fileRepositoryCandidateEffects.ts: besideWorktrees(runGit)',
      'infrastructure/local/gitRepository.ts: runGitBesideWorktrees',
      'infrastructure/local/gitSubmodule.ts: runGitBesideWorktrees',
      'infrastructure/local/repositoryMirrorCache.ts: runGitBesideWorktrees',
    ])
    const given = (file: string) =>
      readFileSync(join(SOURCE, 'modules/source-control/infrastructure', file), 'utf8')
    expect(given('repositoryPublicationTransport.ts')).toContain('besideWorktrees(input.runGit)')
    // The daemon's session for a task image sends its commands to this operation.
    expect(given('crewstation/publicationTransport.ts')).toContain("'git',")
    expect(given('crewstation/taskImageWorkspace.ts')).toContain(
      'return runGitBesideWorktrees(workPath(input.path), input.args',
    )
  })
})

const SOURCE = resolve(import.meta.dir, '..', 'src')

/** What runs each `[…, 'fetch', …]` of a file. */
function fetchCommands(name: string, text: string): string[] {
  if (!text.includes("'fetch'")) return []
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
  const runners: string[] = []
  const visit = (node: ts.Node, calls: readonly string[]): void => {
    const isFetch = (element: ts.Expression) =>
      ts.isStringLiteral(element) && element.text === 'fetch'
    if (ts.isArrayLiteralExpression(node) && node.elements.some(isFetch))
      runners.push(calls.filter((call) => call !== 'literalGitOperands').at(-1) ?? '-')
    const inside = ts.isCallExpression(node) ? [...calls, node.expression.getText()] : calls
    ts.forEachChild(node, (child) => visit(child, inside))
  }
  visit(source, [])
  return runners
}

function productionFiles(): { readonly name: string; readonly path: string }[] {
  return readdirSync(SOURCE, { recursive: true, encoding: 'utf8' })
    .map((name) => name.replaceAll('\\', '/'))
    .filter((name) => name.endsWith('.ts'))
    .sort()
    .map((name) => ({ name, path: join(SOURCE, name) }))
}

/** The git commands that read or change the registry of worktrees (`git help worktree`). */
const SUBCOMMANDS = new Set(['add', 'list', 'lock', 'move', 'prune', 'remove', 'repair', 'unlock'])
const LOCK = 'withWorktreeRegistryLock'

/** The functions of a file that do nothing but run what they are given under the lock of their first parameter. */
function lockingHelpers(source: ts.SourceFile): Set<string> {
  const names = new Set<string>()
  for (const statement of source.statements) {
    if (!ts.isFunctionDeclaration(statement) || statement.name === undefined) continue
    const [only, ...more] = statement.body?.statements ?? []
    if (only === undefined || more.length > 0 || !ts.isReturnStatement(only)) continue
    const call = only.expression
    if (call === undefined || !ts.isCallExpression(call) || call.expression.getText() !== LOCK)
      continue
    if (call.arguments[0]?.getText() !== statement.parameters[0]?.name.getText()) continue
    names.add(statement.name.text)
  }
  return names
}

/** Every `['worktree', '<subcommand>', …]` of a file, and whether it runs under the lock. */
function registryCommands(
  name: string,
  text: string,
): { readonly at: string; readonly locked: boolean }[] {
  if (!text.includes("'worktree'")) return []
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
  const all: ts.Node[] = []
  const visit = (node: ts.Node): void => {
    all.push(node)
    ts.forEachChild(node, visit)
  }
  visit(source)
  const helpers = lockingHelpers(source)
  const enclosing = (node: ts.Node): ts.FunctionDeclaration | undefined => {
    let at: ts.Node | undefined = node.parent
    while (at !== undefined && !(ts.isFunctionDeclaration(at) && at.name !== undefined))
      at = at.parent
    return at
  }
  const uses = (of: string, within: ts.Node, except: ts.Node) =>
    all.filter(
      (node): node is ts.Identifier =>
        ts.isIdentifier(node) &&
        node.text === of &&
        node !== except &&
        node.pos >= within.pos &&
        node.end <= within.end,
    )
  const underLock = (node: ts.Node, asked: ReadonlySet<ts.Node>): boolean => {
    let at: ts.Node = node
    let itself = true
    /** The repository the command runs in, once a call takes it (`runGit(repository, […])`). */
    let repository: string | undefined
    while (at.parent !== undefined) {
      const parent: ts.Node = at.parent
      if (ts.isCallExpression(parent) && parent.expression !== at) {
        const [first] = parent.arguments
        const callee = parent.expression.getText()
        if (callee === LOCK) return repository === undefined || repository === first?.getText()
        if (helpers.has(callee)) return true
        if (first !== at) repository ??= first?.getText()
      }
      // Kept in a variable first: what counts is where the variable is handed on (`args.push(…)` hands on nothing).
      if (itself && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
        const handedOn = uses(parent.name.text, enclosing(parent) ?? source, parent.name).filter(
          (use) => !ts.isPropertyAccessExpression(use.parent),
        )
        return handedOn.length > 0 && handedOn.every((use) => underLock(use, asked))
      }
      if (!ts.isConditionalExpression(parent)) itself = false
      if (ts.isFunctionDeclaration(parent) && parent.name !== undefined) {
        const exported = parent.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
        // An inner function belongs to its callers: all of them hold the lock.
        if (exported === true || asked.has(parent)) return false
        const callers = uses(parent.name.text, source, parent.name)
        const chain = new Set([...asked, parent])
        return callers.length > 0 && callers.every((caller) => underLock(caller, chain))
      }
      at = parent
    }
    return false
  }
  return all.flatMap((node) => {
    if (!ts.isArrayLiteralExpression(node)) return []
    const command = node.elements.findIndex(
      (element) => ts.isStringLiteral(element) && element.text === 'worktree',
    )
    const subcommand = command < 0 ? undefined : node.elements[command + 1]
    if (subcommand === undefined || !ts.isStringLiteral(subcommand)) return []
    if (!SUBCOMMANDS.has(subcommand.text)) return []
    return [
      { at: `${name}: ${enclosing(node)?.name?.text ?? '-'}`, locked: underLock(node, new Set()) },
    ]
  })
}
