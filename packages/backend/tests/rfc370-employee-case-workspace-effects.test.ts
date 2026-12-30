import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { posix } from 'node:path'

import { bindEmployeeCaseWorkspaceParticipant } from '@/modules/source-control/composition'
import type {
  EmployeeCaseGitOperand,
  EmployeeCaseWorkspaceEffects,
  EmployeeCaseWorkspaceStepEffectsFactory,
} from '@/modules/source-control/application/ports/employeeCaseWorkspaceEffects'
import type {
  RepositoryCandidateFileFacts,
  RepositoryCandidateGitOutcome,
} from '@/modules/source-control/application/ports/repositoryCandidateEffects'
import type { RepositoryRef, WorkspaceRef } from '@/modules/source-control/public/types'
import { repoRef, wsRef } from './helpers/workspaceRefs'
import { createTestRepositoryPublicationTransport } from './helpers/taskExecutionTestTopology'

const SHA = 'a'.repeat(40)
const OK: RepositoryCandidateGitOutcome = { exitCode: 0, stdout: '', stderr: '' }
const utf8 = (text: string) => new TextEncoder().encode(text)

interface Entry {
  kind: RepositoryCandidateFileFacts['kind']
  mode: number
  bytes?: Uint8Array
}

class Fixture {
  readonly entries = new Map<string, Entry>()
  readonly references = new Map<string, string>()
  readonly paths = new Map<string, string>()
  readonly hooks = new Map<string, () => Promise<void>>()
  readonly trace: string[] = []
  readonly commands: Array<{
    cwd: string
    operands: readonly EmployeeCaseGitOperand[]
    argv: readonly string[]
  }> = []
  readonly scopes: SelectedScope[] = []
  /** What a clone of the baseline brings along. */
  readonly baseline = new Map<string, Uint8Array>()
  readonly factory = new SelectedFactory(this)
  gitResult: (argv: readonly string[]) => RepositoryCandidateGitOutcome = (argv) =>
    argv[0] === 'rev-parse' ? { ...OK, stdout: `${SHA}\n` } : OK

  // RFC-729: the fixture stands where development automation hands Source Control its references.
  reference(path: string): WorkspaceRef {
    const normalized = posix.normalize(path)
    const known = this.references.get(normalized)
    if (known !== undefined) return wsRef(known)
    const reference = `artifact:employee-case:${this.references.size}`
    this.references.set(normalized, reference)
    this.paths.set(reference, normalized)
    return wsRef(reference)
  }

  repository(path: string): RepositoryRef {
    return repoRef(this.reference(path))
  }

  path(reference: string): string {
    const path = this.paths.get(reference)
    if (path === undefined) throw new Error(`fixture received an unbound reference: ${reference}`)
    return path
  }

  directory(path: string) {
    this.entries.set(path, { kind: 'directory', mode: 0o755 })
  }

  file(path: string, bytes: Uint8Array, mode = 0o644) {
    let parent = posix.dirname(path)
    while (parent !== '.' && !this.entries.has(parent)) {
      this.directory(parent)
      parent = posix.dirname(parent)
    }
    this.entries.set(path, { kind: 'file', mode, bytes })
  }

  async enter(method: string, detail = '') {
    this.trace.push(detail === '' ? method : `${method}:${detail}`)
    await this.hooks.get(method)?.()
  }

  hold(method: string) {
    const entered = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    this.hooks.set(method, async () => {
      entered.resolve()
      await released.promise
    })
    return { entered: entered.promise, release: () => released.resolve() }
  }

  sourceTree(root = 'case/workspace') {
    this.directory(root)
    this.file(`${root}/b.bin`, new Uint8Array([0, 255, 128, 10]), 0o100751)
    this.file(`${root}/a.txt`, utf8('中😀\n'), 0o100640)
    this.file(`${root}/sub/c.txt`, utf8('nested\n'), 0o100600)
    this.file(`${root}/.agent-workflow/receipt.json`, utf8('{}'), 0o100644)
    this.file(`${root}/.git/HEAD`, utf8('ignored git metadata'), 0o100644)
    return this.reference(root)
  }

  /** What every way to get a workspace is told about the Case. */
  scene() {
    return {
      caseRoot: this.reference('cases/one'),
      baselineRepoPath: this.repository('baselines/one'),
      baselineSha: SHA,
    }
  }

  expectedCheckpointDigest() {
    const hash = createHash('sha256')
    for (const [name, bytes, mode] of [
      ['.agent-workflow/receipt.json', utf8('{}'), 0o644],
      ['a.txt', utf8('中😀\n'), 0o640],
      ['b.bin', new Uint8Array([0, 255, 128, 10]), 0o751],
      ['sub/c.txt', utf8('nested\n'), 0o600],
    ] as const) {
      hash.update(`${name}\u0000${mode}\u0000`)
      hash.update(bytes)
      hash.update('\u0000')
    }
    return hash.digest('hex')
  }

  participant() {
    return bindEmployeeCaseWorkspaceParticipant({
      publicationTransport: createTestRepositoryPublicationTransport(),
      effects: this.factory,
    })
  }
}

class SelectedFactory implements EmployeeCaseWorkspaceStepEffectsFactory {
  readonly #fixture: Fixture
  constructor(fixture: Fixture) {
    this.#fixture = fixture
    Object.freeze(this)
  }
  async acquire() {
    await this.#fixture.enter('acquire')
    const scope = new SelectedScope(this.#fixture)
    this.#fixture.scopes.push(scope)
    return scope
  }
}

class SelectedScope implements EmployeeCaseWorkspaceEffects {
  readonly #fixture: Fixture
  constructor(fixture: Fixture) {
    this.#fixture = fixture
    Object.freeze(this)
  }
  resolve(reference: string, ...segments: readonly string[]) {
    return this.#fixture.reference(posix.join(this.#fixture.path(reference), ...segments))
  }
  sibling(reference: string, suffix: string) {
    return this.#fixture.reference(this.#fixture.path(reference) + suffix)
  }
  async exists(reference: string) {
    await this.#fixture.enter('exists', this.#fixture.path(reference))
    return this.#fixture.entries.has(this.#fixture.path(reference))
  }
  async stat(reference: string): Promise<RepositoryCandidateFileFacts | null> {
    await this.#fixture.enter('stat', this.#fixture.path(reference))
    const entry = this.#fixture.entries.get(this.#fixture.path(reference))
    return entry === undefined ? null : { kind: entry.kind, mode: entry.mode }
  }
  async list(reference: string) {
    const root = this.#fixture.path(reference)
    await this.#fixture.enter('list', root)
    return Object.freeze(
      [...this.#fixture.entries.keys()]
        .filter((path) => posix.dirname(path) === root && path !== root)
        .map((path) => posix.basename(path))
        .reverse(),
    )
  }
  async createDirectory(reference: string) {
    const path = this.#fixture.path(reference)
    await this.#fixture.enter('createDirectory', path)
    this.#fixture.directory(path)
  }
  async copyFile(source: string, target: string) {
    const from = this.#fixture.path(source)
    const to = this.#fixture.path(target)
    await this.#fixture.enter('copyFile', `${from}->${to}`)
    const entry = this.#fixture.entries.get(from)
    if (entry?.bytes === undefined) throw new Error('fixture source file is missing')
    this.#fixture.entries.set(to, { ...entry, bytes: entry.bytes.slice() })
  }
  async setMode(reference: string, mode: number) {
    const path = this.#fixture.path(reference)
    await this.#fixture.enter('setMode', path)
    this.#fixture.entries.get(path)!.mode = mode
  }
  async readBytes(reference: string) {
    const path = this.#fixture.path(reference)
    await this.#fixture.enter('readBytes', path)
    return this.#fixture.entries.get(path)!.bytes!.slice()
  }
  async writeText(reference: string, text: string) {
    const path = this.#fixture.path(reference)
    await this.#fixture.enter('writeText', path)
    this.#fixture.file(path, utf8(text))
  }
  async remove(reference: string) {
    const root = this.#fixture.path(reference)
    await this.#fixture.enter('remove', root)
    for (const path of this.#fixture.entries.keys()) {
      if (path === root || path.startsWith(root + '/')) this.#fixture.entries.delete(path)
    }
  }
  async move(source: string, target: string) {
    const from = this.#fixture.path(source)
    const to = this.#fixture.path(target)
    await this.#fixture.enter('move', `${from}->${to}`)
    // As on a disk: a folder does not go to where one lies already.
    if (this.#fixture.entries.has(to)) throw new Error(`fixture move onto ${to}`)
    for (const [path, entry] of [...this.#fixture.entries]) {
      if (path === from || path.startsWith(from + '/')) {
        this.#fixture.entries.delete(path)
        this.#fixture.entries.set(to + path.slice(from.length), entry)
      }
    }
  }
  async runGit(cwd: string, operands: readonly EmployeeCaseGitOperand[]) {
    const argv = operands.map((operand) =>
      operand.kind === 'literal'
        ? operand.value
        : `materialized(${this.#fixture.path(operand.reference)})`,
    )
    this.#fixture.commands.push({ cwd, operands, argv })
    await this.#fixture.enter('runGit', argv.join(' '))
    if (argv[0] === 'clone') {
      const target = operands.at(-1)!
      if (target.kind !== 'reference') throw new Error('clone target must be an explicit reference')
      const root = this.#fixture.path(target.reference)
      this.#fixture.directory(root)
      this.#fixture.directory(`${root}/.git`)
      for (const [path, bytes] of this.#fixture.baseline)
        this.#fixture.file(`${root}/${path}`, bytes)
    }
    return this.#fixture.gitResult(argv)
  }
  async close() {
    await this.#fixture.enter('close')
  }
}

async function awaitEffect(entered: Promise<void>, pending: Promise<unknown>) {
  await Promise.race([
    entered,
    pending.then(() => {
      throw new Error('operation completed before the selected effect ACK')
    }),
  ])
}

describe('RFC-370 complete selected EmployeeCase content and Git scope', () => {
  for (const method of ['copyFile', 'readBytes', 'move', 'close'] as const) {
    test(`checkpoint waits for ${method} ACK and retains binary/mode/tree digest`, async () => {
      const fixture = new Fixture()
      const workspacePath = fixture.sourceTree()
      const checkpointRoot = fixture.reference('checkpoints/round-1')
      const held = fixture.hold(method)
      let settled = false
      const pending = fixture
        .participant()
        .checkpoint({ workspacePath, checkpointRoot })
        .then((receipt) => {
          settled = true
          return receipt
        })
      await awaitEffect(held.entered, pending)
      expect(settled).toBe(false)
      expect(Object.hasOwn(fixture.factory, 'acquire')).toBe(false)
      expect(Object.hasOwn(fixture.scopes[0]!, 'copyFile')).toBe(false)
      held.release()
      expect(await pending).toEqual({ checkpointDigest: fixture.expectedCheckpointDigest() })
      expect(fixture.entries.get('checkpoints/round-1/b.bin')).toEqual({
        kind: 'file',
        mode: 0o751,
        bytes: new Uint8Array([0, 255, 128, 10]),
      })
      expect(fixture.entries.has('checkpoints/round-1/.git')).toBe(false)
      expect(fixture.entries.has('checkpoints/round-1/.agent-workflow/receipt.json')).toBe(true)
      expect(fixture.trace.at(-1)).toBe('close')
      expect(fixture.scopes).toHaveLength(1)
      expect(existsSync(checkpointRoot)).toBe(false)
    })
  }

  test('clone maps only tagged operands, preserves literal values and publishes after move ACK', async () => {
    const fixture = new Fixture()
    const caseRoot = fixture.reference('cases/one')
    const baselineRepoPath = fixture.repository('baselines/one')
    const baselineSha = baselineRepoPath
    const held = fixture.hold('move')
    const pending = fixture.participant().materialize({ caseRoot, baselineRepoPath, baselineSha })
    await awaitEffect(held.entered, pending)
    expect(fixture.trace).not.toContain('close')
    expect(fixture.commands[0]!.operands.map((operand) => operand.kind)).toEqual([
      'literal',
      'literal',
      'literal',
      'reference',
      'reference',
    ])
    expect(fixture.commands[0]!.argv.slice(0, 4)).toEqual([
      'clone',
      '--no-hardlinks',
      '--quiet',
      'materialized(baselines/one)',
    ])
    expect(fixture.commands[1]!.argv).toEqual(['checkout', '--quiet', '--detach', baselineSha])
    expect(fixture.commands[2]!.argv).toEqual(['remote', 'remove', 'origin'])
    held.release()
    expect(await pending).toEqual({ workspacePath: fixture.reference('cases/one/workspace') })
    expect(fixture.entries.get('cases/one/workspace/.git/info/exclude')!.bytes).toEqual(
      utf8('.agent-workflow/\n'),
    )
    expect(fixture.scopes).toHaveLength(1)
    expect(fixture.trace.at(-1)).toBe('close')
  })

  test('rematerialize retains the current platform overlay and closes one shared scope', async () => {
    const fixture = new Fixture()
    fixture.file('cases/one/workspace/.agent-workflow/run.json', utf8('original platform receipt'))
    const caseRoot = fixture.reference('cases/one')
    const result = await fixture.participant().rematerialize({
      caseRoot,
      baselineRepoPath: fixture.repository('baselines/one'),
      baselineSha: SHA,
      currentWorkspacePath: fixture.reference('cases/one/workspace'),
    })
    expect(result.workspacePath).toBe(fixture.reference('cases/one/workspace'))
    expect(fixture.entries.get('cases/one/workspace/.agent-workflow/run.json')!.bytes).toEqual(
      utf8('original platform receipt'),
    )
    expect([...fixture.entries.keys()].some((path) => path.includes('.platform-'))).toBe(false)
    // Two for the platform's folder, and since RFC-748 two for the Case: whether a stop left it beside its place, and
    // whether there is one to set aside.
    expect(fixture.trace.filter((entry) => entry.startsWith('exists:'))).toHaveLength(4)
    expect(fixture.scopes).toHaveLength(1)
  })

  test('a held clone failure preserves the old Case and closes after staging cleanup', async () => {
    const fixture = new Fixture()
    fixture.file('cases/one/workspace/old.txt', utf8('original Case'))
    const held = fixture.hold('runGit')
    fixture.gitResult = () => ({ ...OK, exitCode: 1, stderr: 'selected-clone-failed' })
    const pending = fixture.participant().materialize({
      caseRoot: fixture.reference('cases/one'),
      baselineRepoPath: fixture.repository('baselines/one'),
      baselineSha: SHA,
    })
    await awaitEffect(held.entered, pending)
    expect(fixture.trace).not.toContain('close')
    expect(fixture.trace.some((entry) => entry.startsWith('move:'))).toBe(false)
    held.release()
    await expect(pending).rejects.toThrow('materialization failed: selected-clone-failed')
    expect(fixture.entries.get('cases/one/workspace/old.txt')!.bytes).toEqual(utf8('original Case'))
    expect([...fixture.entries.keys()].some((path) => path.includes('.tmp-'))).toBe(false)
    expect(fixture.commands).toHaveLength(1)
    expect(fixture.trace.at(-1)).toBe('close')
  })

  test('restore verifies the checkpoint before clone and reuses the same scope for the overlay', async () => {
    const fixture = new Fixture()
    const checkpointRoot = fixture.sourceTree('checkpoint')
    fixture.entries.delete('checkpoint/.git/HEAD')
    fixture.entries.delete('checkpoint/.git')
    const input = {
      caseRoot: fixture.reference('cases/restored'),
      baselineRepoPath: fixture.repository('baselines/one'),
      baselineSha: SHA,
      checkpointRoot,
      expectedCheckpointDigest: 'wrong-digest',
    }
    await expect(fixture.participant().restore(input)).rejects.toThrow('checkpoint digest mismatch')
    expect(fixture.commands).toHaveLength(0)
    expect(fixture.trace.at(-1)).toBe('close')
    fixture.trace.length = 0
    const restored = await fixture.participant().restore({
      ...input,
      expectedCheckpointDigest: fixture.expectedCheckpointDigest(),
    })
    expect(restored.workspacePath).toBe(fixture.reference('cases/restored/workspace'))
    expect(fixture.entries.get('cases/restored/workspace/b.bin')!.bytes).toEqual(
      new Uint8Array([0, 255, 128, 10]),
    )
    expect(fixture.trace.filter((entry) => entry === 'acquire')).toHaveLength(1)
    expect(fixture.trace.filter((entry) => entry === 'close')).toHaveLength(1)
    expect(fixture.trace[1]).toBe('exists:checkpoint')
  })

  // The checkpoint used to be copied over a fresh clone of the baseline, so a file that the Case had deleted or renamed
  // was back: in the next attempt of a round, and in the hand-over to the merge request, which then stopped with
  // `graph-mr-handoff-candidate-drifted` (found by the design review of RFC-748, 2026-12-26).
  describe('restore gives the tree of the checkpoint', () => {
    function scene() {
      const fixture = new Fixture()
      const checkpointRoot = fixture.sourceTree('checkpoint')
      fixture.entries.delete('checkpoint/.git/HEAD')
      fixture.entries.delete('checkpoint/.git')
      for (const path of ['a.txt', 'deleted.txt', 'old/deep/renamed.txt', 'sub/other.txt'])
        fixture.baseline.set(path, utf8('baseline'))
      fixture.file('cases/restored/workspace/current.txt', utf8('current'))
      const restore = () =>
        fixture.participant().restore({
          caseRoot: fixture.reference('cases/restored'),
          baselineRepoPath: fixture.repository('baselines/one'),
          baselineSha: SHA,
          checkpointRoot,
          expectedCheckpointDigest: fixture.expectedCheckpointDigest(),
        })
      const files = (root: string) =>
        [...fixture.entries]
          .filter(([path, entry]) => path.startsWith(`${root}/`) && entry.kind === 'file')
          .map(([path]) => path.slice(root.length + 1))
          .sort()
      return { fixture, restore, files }
    }

    test('what the checkpoint lacks is not brought back from the baseline', async () => {
      const { fixture, restore, files } = scene()
      await restore()
      expect(files('cases/restored/workspace')).toEqual(
        [...files('checkpoint'), '.git/info/exclude'].sort(),
      )
      expect(fixture.entries.get('cases/restored/workspace/a.txt')!.bytes).toEqual(utf8('中😀\n'))
      expect([...fixture.entries.keys()].some((path) => path.includes('/old'))).toBe(false)
    })

    test('a copy that fails leaves the Case as it was', async () => {
      const { fixture, restore, files } = scene()
      const before = files('cases/restored')
      fixture.hooks.set('copyFile', async () => {
        throw new Error('disk full')
      })
      await expect(restore()).rejects.toThrow('disk full')
      expect(files('cases/restored')).toEqual(before)
      expect([...fixture.entries.keys()].some((path) => path.includes('.tmp-'))).toBe(false)
      expect(fixture.trace.at(-1)).toBe('close')
    })
  })

  // The old workspace used to be removed before the new one took its place. A service that ended during that removal went on
  // in what was left of it: the next round started without a part of the files, and they were delivered as deleted (found
  // by the implementation gate of RFC-748, 2026-12-29).
  describe('the exchange of a workspace', () => {
    const PLATFORM = '.agent-workflow/run.json'
    const OLD = [
      '.git/HEAD',
      PLATFORM,
      'a.txt',
      'cmd/one.txt',
      'cmd/two.txt',
      'left-by-a-crash.txt',
    ]
    const ways = {
      materialize: (fixture: Fixture) => fixture.participant().materialize(fixture.scene()),
      rematerialize: (fixture: Fixture) =>
        fixture.participant().rematerialize({
          ...fixture.scene(),
          currentWorkspacePath: fixture.reference('cases/one/workspace'),
        }),
      restore: (fixture: Fixture) =>
        fixture.participant().restore({
          ...fixture.scene(),
          checkpointRoot: fixture.reference('checkpoint'),
          expectedCheckpointDigest: fixture.expectedCheckpointDigest(),
        }),
    }
    function withOldWorkspace() {
      const fixture = new Fixture()
      fixture.sourceTree('checkpoint')
      fixture.entries.delete('checkpoint/.git/HEAD')
      fixture.entries.delete('checkpoint/.git')
      for (const path of ['a.txt', 'cmd/one.txt', 'new.txt'])
        fixture.baseline.set(path, utf8('baseline'))
      for (const path of OLD) fixture.file(`cases/one/workspace/${path}`, utf8('old'))
      return fixture
    }
    /** Every file of the workspace with its content. */
    const workspace = (fixture: Fixture) =>
      Object.fromEntries(
        [...fixture.entries]
          .filter(([path, { kind }]) => path.startsWith('cases/one/') && kind === 'file')
          .map(([path, { bytes }]) => [path, new TextDecoder().decode(bytes)] as const)
          .sort(([a], [b]) => a.localeCompare(b)),
      )
    const besides = (fixture: Fixture) =>
      [...fixture.entries.keys()].filter((path) => path.startsWith('cases/one.replaced'))
    /** The service ends at the `nth` step that changes files; a removal has got half way by then. */
    function endAt(fixture: Fixture, nth: number) {
      const enter = fixture.enter.bind(fixture)
      let left = nth
      let ended = false
      fixture.enter = async (method, detail = '') => {
        if (!ended && CHANGES.has(method) && left-- === 0) {
          ended = true
          if (method === 'remove')
            [...fixture.entries.keys()]
              .filter((path) => path.startsWith(`${detail}/`))
              .forEach((path, index) => index % 2 || fixture.entries.delete(path))
        }
        if (ended) throw new Error('the service has ended')
        await enter(method, detail)
      }
      return { ended: () => ended, restart: () => void (fixture.enter = enter) }
    }
    const CHANGES = new Set([
      'copyFile',
      'createDirectory',
      'move',
      'remove',
      'runGit',
      'setMode',
      'writeText',
    ])

    for (const [name, exchange] of Object.entries(ways))
      test(`${name}: wherever the service ends, the whole old or the whole new workspace is there afterwards`, async () => {
        const undisturbed = withOldWorkspace()
        const before = workspace(undisturbed)
        await exchange(undisturbed)
        const after = workspace(undisturbed)
        expect(after).not.toEqual(before)
        expect(besides(undisturbed)).toEqual([])
        const found: string[] = []
        for (let nth = 0; ; nth++) {
          const fixture = withOldWorkspace()
          const service = endAt(fixture, nth)
          const outcome = await exchange(fixture).then(
            () => 'done',
            () => 'stopped',
          )
          if (!service.ended()) {
            expect(outcome).toBe('done')
            break
          }
          service.restart()
          await fixture.participant().settle({ caseRoot: fixture.reference('cases/one') })
          const now = workspace(fixture)
          expect([before, after]).toContainEqual(now)
          found.push(Bun.deepEquals(now, before) ? 'old' : 'new')
          // Done once more it ends as if nothing had happened, and takes along what the stop left.
          await exchange(fixture)
          expect(workspace(fixture)).toEqual(after)
          expect(besides(fixture)).toEqual([])
        }
        // The old one until the new one has taken its place; what is only cleaned up after that changes nothing.
        expect(found.join(' ')).toMatch(/^(old ){5,}new( new)*$/)
      })

    test('a workspace that is set aside is found by the next exchange, with what the platform keeps in it', async () => {
      const fixture = withOldWorkspace()
      const scope = await fixture.factory.acquire()
      await scope.move(fixture.reference('cases/one'), fixture.reference('cases/one.replaced'))
      await ways.rematerialize(fixture)
      expect(workspace(fixture)[`cases/one/workspace/${PLATFORM}`]).toBe('old')
      expect(besides(fixture)).toEqual([])
    })

    test('when the new workspace cannot take its place, the old one goes back to it', async () => {
      const fixture = withOldWorkspace()
      const before = workspace(fixture)
      fixture.hooks.set('move', async () => {
        if (fixture.trace.at(-1)!.includes('.tmp-')) throw new Error('the folder is in use')
      })
      await expect(ways.restore(fixture)).rejects.toThrow('the folder is in use')
      expect(workspace(fixture)).toEqual(before)
      expect(besides(fixture)).toEqual([])
    })

    test('an old workspace that cannot be removed is no reason to fail, and goes with the next exchange', async () => {
      const fixture = withOldWorkspace()
      fixture.hooks.set('remove', async () => {
        if (fixture.trace.some((entry) => entry.startsWith('move:')))
          throw new Error('a file is in use')
      })
      await ways.restore(fixture)
      const after = workspace(fixture)
      expect(Object.keys(after)).toContain('cases/one/workspace/sub/c.txt')
      expect(besides(fixture)).not.toEqual([])
      fixture.hooks.delete('remove')
      await ways.restore(fixture)
      expect(workspace(fixture)).toEqual(after)
      expect(besides(fixture)).toEqual([])
    })
  })

  test('remote head, baseline selection and commit import retain exact Git outcome decisions', async () => {
    const fixture = new Fixture()
    const baselineRepoPath = fixture.repository('baselines/one')
    const participant = fixture.participant()
    expect(
      await participant.fetchRemoteHead({
        baselineRepoPath,
        remoteUrl: './remote-fixture',
        branch: 'topic',
        expectedHeadSha: 'b'.repeat(40),
      }),
    ).toEqual({
      ok: false,
      code: 'remote-head-moved',
      expectedHeadSha: 'b'.repeat(40),
      actualHeadSha: SHA,
    })
    expect(fixture.commands[0]!.operands.every((operand) => operand.kind === 'literal')).toBe(true)
    expect(fixture.commands[0]!.argv).toEqual([
      'fetch',
      '--quiet',
      '--no-tags',
      './remote-fixture',
      'refs/heads/topic',
    ])
    expect(
      await participant.resolveBaseline({
        baselineRepoPath,
        preferredBranch: null,
        sourceBranch: 'source-topic',
      }),
    ).toEqual({ baselineSha: SHA, targetBranch: 'main', remoteHeadSha: SHA })
    const sourceRepoPath = fixture.reference('cases/source/workspace')
    await participant.importCommit({ baselineRepoPath, sourceRepoPath, commitSha: SHA })
    expect(fixture.commands.at(-2)!.argv).toEqual([
      'fetch',
      '--quiet',
      '--no-tags',
      'materialized(cases/source/workspace)',
      SHA,
    ])
    expect(fixture.commands.at(-2)!.operands[3]).toEqual({
      kind: 'reference',
      reference: sourceRepoPath,
    })
    fixture.gitResult = (argv) => (argv[0] === 'rev-parse' ? { ...OK, stdout: 'different\n' } : OK)
    await expect(
      participant.importCommit({ baselineRepoPath, sourceRepoPath, commitSha: SHA }),
    ).rejects.toThrow('imported commit identity mismatch')
    expect(fixture.scopes).toHaveLength(4)
    expect(fixture.trace.filter((entry) => entry === 'close')).toHaveLength(4)
  })

  test('selected operation and close failures preserve both identities and never use native paths', async () => {
    const fixture = new Fixture()
    const operationFailure = new Error('selected-copy-failed')
    const closeFailure = new Error('selected-close-failed')
    fixture.hooks.set('copyFile', async () => {
      throw operationFailure
    })
    fixture.hooks.set('close', async () => {
      throw closeFailure
    })
    const result = await fixture
      .participant()
      .checkpoint({
        workspacePath: fixture.sourceTree(),
        checkpointRoot: fixture.reference('checkpoints/failure'),
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      )
    expect(result).toBeInstanceOf(AggregateError)
    expect((result as AggregateError).errors).toEqual([operationFailure, closeFailure])
    expect([...fixture.entries.keys()].some((path) => path.startsWith('checkpoints/failure'))).toBe(
      false,
    )
    expect(fixture.trace.at(-1)).toBe('close')
    expect(fixture.commands).toHaveLength(0)
  })

  test('baseline fallback retains all four original candidates in order', async () => {
    const fixture = new Fixture()
    fixture.gitResult = (argv) =>
      argv[2] === 'HEAD^{commit}' ? { ...OK, stdout: `${SHA}\n` } : { ...OK, exitCode: 1 }
    expect(
      await fixture.participant().resolveBaseline({
        baselineRepoPath: fixture.repository('baselines/one'),
        preferredBranch: 'feature',
        sourceBranch: null,
      }),
    ).toEqual({ baselineSha: SHA, targetBranch: 'feature', remoteHeadSha: null })
    expect(fixture.commands.map((command) => command.argv)).toEqual([
      ['rev-parse', '--verify', 'refs/remotes/origin/feature^{commit}'],
      ['rev-parse', '--verify', 'refs/heads/feature^{commit}'],
      ['rev-parse', '--verify', 'feature^{commit}'],
      ['rev-parse', '--verify', 'HEAD^{commit}'],
    ])
    expect(fixture.trace.at(-1)).toBe('close')
  })

  // RFC-729: the participant's `discard` had no production caller and was deleted; waiting for the selected release is
  // covered by the checkpoint tests above, and the incomplete-scope check moved to another use case.
  test('an incomplete selected scope never falls back', async () => {
    let closed = 0
    const incomplete = bindEmployeeCaseWorkspaceParticipant({
      publicationTransport: createTestRepositoryPublicationTransport(),
      effects: {
        acquire: () =>
          ({
            close() {
              closed++
            },
          }) as EmployeeCaseWorkspaceEffects,
      },
    })
    await expect(
      incomplete.checkpoint({
        workspacePath: wsRef('artifact:incomplete'),
        checkpointRoot: wsRef('artifact:incomplete-checkpoint'),
      }),
    ).rejects.toThrow('employee-case-workspace-effects-incomplete')
    expect(closed).toBe(1)
    expect(existsSync('artifact:incomplete')).toBe(false)
  })
})
