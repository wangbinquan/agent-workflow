// Tasks whose agents really run in git wrappers and loops, and a person who gives a question to one of the nodes, sends
// a document back, retries a node or settles a merge. Shared by the tests about a wrapper that goes on after it had
// finished and about one that stands aside while something in front of it runs again.
import { expect } from 'bun:test'
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import {
  migrateWorkflowDefinitionToLatest,
  REVIEW_INPUT_PORT_NAME,
  type WorkflowDefinition,
  type WorkflowEdge,
  type WorkflowNode,
} from '@agent-workflow/shared'

import { runGit } from '@/platform/execution/local/gitProcess'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { ContentStore } from '@/platform/content/contentStore'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

import { cancelViaEngine } from './cancelEngine'
import type { ProviderHarness } from './eachProvider'
import {
  patchNodeRunFixture,
  readNodeRunFixtures,
  readNodeRunOutputFixtures,
  readTaskFixtures,
  workflowFixture,
} from './model'
import { readReviewFixture } from './model/content'
import { withO2Closure } from './o2Closure'
import {
  agentNode,
  ASK,
  ASKED,
  edge,
  newId,
  say,
  taskTurns,
  type seedAgent,
  type Step,
  type TurnsTask,
} from './questionTurns'
import { createRetryEngine } from './retryEngine'
import { submitReviewDecision } from './reviewUseCases'
import { installTaskLifecycleAfterCommitTestPump } from './taskLifecycleCommittedEvents'
import { testTaskTerminalWatch } from './taskTerminalWatch'
import { workspaceMaintenanceForTest } from './workspaceMaintenance'

/**
 * Where a value comes from: `node.port`, `node` for the port that such a node has, `in` for what the task was given, or a
 * word of the prompt's own like `{{__iteration__}}`.
 */
type From = string
type Reads = Readonly<Record<string, From>>

/** A workflow in short. Every agent hands over a port `out`, and is told what it reads port by port. */
export interface Plan {
  readonly agents: Readonly<Record<string, Reads>>
  /** The nodes in each git wrapper. */
  readonly git?: Readonly<Record<string, readonly string[]>>
  readonly loop?: Readonly<Record<string, Loop>>
  /** The nodes in each fan-out, which take the list `over` item by item: a node in it reads `fan-out.item`. */
  readonly fanOut?: Readonly<Record<string, { nodes: readonly string[]; over: From }>>
  /** Which document a review shows, and what else runs again when it is sent back. */
  readonly reviews?: Readonly<Record<string, { shows: From; again?: readonly string[] }>>
  /** The agents that may ask a person. */
  readonly asks?: readonly string[]
  /** Those of them that go on in their session when they are answered. */
  readonly resumes?: readonly string[]
  /** The agents' titles, where a case is about them. */
  readonly titles?: Readonly<Record<string, string>>
  /** What a wrapper takes as a parameter of its own; a node in it reads `wrapper.port`. */
  readonly takes?: Readonly<Record<string, Reads>>
  /** The nodes and edges that this notation has no word for. */
  readonly more?: (agents: AgentIds) => {
    readonly nodes: readonly object[]
    readonly edges: readonly WorkflowEdge[]
  }
}
interface Loop {
  readonly nodes: readonly string[]
  readonly max: number
  /**
   * The port that ends the loop, by saying `is`: `ready` unless it is said here. An empty one stands for no text at all, and
   * `*` for any.
   */
  readonly until: From
  readonly is?: string
  /** The task goes on after the last round. */
  readonly goesOnAnyway?: boolean
}

export const workflowOf =
  (plan: Plan) =>
  (agents: Readonly<Record<string, string>>): WorkflowDefinition => {
    const held: Readonly<Record<string, readonly string[]>> = {
      ...plan.git,
      ...Object.fromEntries(
        Object.entries({ ...plan.loop, ...plan.fanOut }).map(([id, { nodes }]) => [id, nodes]),
      ),
    }
    const portOf = (from: From): [string, string] => {
      if (from === 'in') return ['in1', 'req']
      const [node, port] = from.split('.') as [string, string | undefined]
      const usual =
        node in (plan.git ?? {})
          ? 'git_diff'
          : node in (plan.reviews ?? {})
            ? 'approved_doc'
            : node in (plan.fanOut ?? {})
              ? '__done__'
              : 'out'
      return [node, port ?? usual]
    }
    const bound = (from: From) => {
      const [nodeId, portName] = portOf(from)
      return { nodeId, portName }
    }
    /** A node that asks takes its gate along into the wrapper it is in. */
    const members = (id: string) => [
      ...held[id]!,
      ...held[id]!.filter((node) => plan.asks?.includes(node)).map((node) => `gate-${node}`),
    ]
    const edges: WorkflowEdge[] = []
    const connect = (from: From, to: [string, string]) => {
      if (from.startsWith('{{')) return
      const source = portOf(from)
      edges.push({
        ...edge(`e${edges.length}`, source, to),
        ...(held[source[0]]?.includes(to[0]) ? { boundary: 'wrapper-input' as const } : {}),
      })
    }
    for (const [node, reads] of Object.entries({ ...plan.takes, ...plan.agents }))
      for (const [port, from] of Object.entries(reads)) connect(from, [node, port])
    for (const [id, { over }] of Object.entries(plan.fanOut ?? {})) connect(over, [id, 'item'])
    for (const [review, { shows }] of Object.entries(plan.reviews ?? {}))
      connect(shows, [review, REVIEW_INPUT_PORT_NAME])
    for (const asker of plan.asks ?? []) {
      connect(`${asker}.__clarify__`, [`gate-${asker}`, 'questions'])
      connect(`gate-${asker}.answers`, [asker, '__clarify_response__'])
    }
    const more = plan.more?.(agents)
    return {
      $schema_version: 3,
      inputs: [{ kind: 'text', key: 'req', label: 'r' }],
      nodes: [
        { id: 'in1', kind: 'input', inputKey: 'req' },
        ...Object.entries(plan.agents).map(([id, reads]) => ({
          id,
          kind: 'agent-single',
          ...(plan.titles?.[id] === undefined ? {} : { title: plan.titles[id] }),
          agentName: id,
          agentId: agents[id],
          promptTemplate:
            Object.entries(reads)
              .map(
                ([port, from]) => `<<${port}=[${from.startsWith('{{') ? from : `{{${port}}}`}]>>`,
              )
              .join(' ') || 'go',
        })),
        ...Object.keys(plan.git ?? {}).map((id) => ({
          id,
          kind: 'wrapper-git',
          nodeIds: members(id),
        })),
        ...Object.entries(plan.loop ?? {}).map(
          ([id, { max, until, is = 'ready', goesOnAnyway }]) => ({
            id,
            kind: 'wrapper-loop',
            nodeIds: members(id),
            maxIterations: max,
            ...(goesOnAnyway === true ? { continueOnMaxIterations: true } : {}),
            exitCondition: {
              ...bound(until),
              ...(is === ''
                ? { kind: 'port-empty' }
                : is === '*'
                  ? { kind: 'port-not-empty' }
                  : { kind: 'port-equals', value: is }),
            },
            outputBindings: [{ name: 'out', bind: bound(until) }],
          }),
        ),
        ...Object.entries(plan.fanOut ?? {}).map(([id, { nodes }]) => ({
          id,
          kind: 'wrapper-fanout',
          nodeIds: [...nodes],
          shardSourcePort: 'item',
        })),
        ...Object.entries(plan.reviews ?? {}).map(([id, { again = [] }]) => ({
          id,
          kind: 'review',
          title: id,
          rerunnableOnReject: [...again],
          rerunnableOnIterate: [...again],
        })),
        ...(plan.asks ?? []).map((asker) => ({
          id: `gate-${asker}`,
          kind: 'clarify',
          title: `ask ${asker}`,
          clarifyMode: 'optional',
          ...(plan.resumes?.includes(asker) === true ? { sessionMode: 'inline' } : {}),
        })),
        ...(more?.nodes ?? []),
      ] as WorkflowNode[],
      edges: [...edges, ...(more?.edges ?? [])],
    }
  }

/** A turn that sees the folder it works in: it says which text files there are, once it has changed what `step` says. */
export const LOOKS: Step = { output: { out: '{{files}}' } }
/** A turn that adds text files, named without their ending, and then says something: what it sees, unless told otherwise. */
export const adds = (names: string, says = '{{files}}'): Step => ({
  output: { out: says },
  writeFiles: Object.fromEntries(names.split(' ').map((name) => [`${name}.txt`, '1\n'])),
})
/** A turn that writes whole files. */
export const writes = (files: Readonly<Record<string, string>>, says = '{{files}}'): Step => ({
  output: { out: says },
  writeFiles: files,
})

export type Script = Readonly<Record<string, readonly Step[]>>

/** git{coder} → asker, which asks a person. */
export const CODED = {
  agents: { coder: { req: 'in' }, asker: { diff: 'box' } },
  git: { box: ['coder'] },
  asks: ['asker'],
} as const satisfies Plan
/** git{coder} → loop{asker → fixer}. */
export const LOOPED = {
  ...CODED,
  agents: { ...CODED.agents, fixer: { found: 'asker' } },
  loop: { desk: { nodes: ['asker', 'fixer'], max: 4, until: 'fixer' } },
} as const satisfies Plan
/** The question comes up in the second round of the loop, after the fixer has changed a file in the first. */
export const IN_ROUND_TWO = {
  coder: [adds('a'), adds('c')],
  asker: [say('look again'), ASK, LOOKS],
  fixer: [adds('f', 'fixed'), adds('g', 'ready')],
} satisfies Script

/** A text of a task as the cases write it: a file by its bare name, and what is in it only where a case is about that. */
const plain = (text: string) =>
  text
    .replaceAll(/<\/?aw-input[^>]*>/g, '')
    .replaceAll(/\.txt(=1(?=\s|$))?/g, '')
    .trim()
    .replaceAll(/\s+/g, ' ')

/** The text files in a folder of the task, as the agents name them. */
const textFiles = (directory: string, below = ''): string[] =>
  readdirSync(join(directory, below), { withFileTypes: true })
    .sort((left, right) => (left.name < right.name ? -1 : 1))
    .flatMap((entry) => {
      const path = join(below, entry.name)
      if (entry.isDirectory()) return entry.name.startsWith('.') ? [] : textFiles(directory, path)
      return entry.name.endsWith('.txt')
        ? [`${path}=${readFileSync(join(directory, path), 'utf8').trim().replaceAll('\n', '/')}`]
        : []
    })

/** The folders below `directory` in which a person settles a merge. */
const toSettle = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    !entry.isDirectory() || ['.git', 'node_modules'].includes(entry.name)
      ? []
      : entry.name.startsWith('resolve-')
        ? [join(directory, entry.name)]
        : toSettle(join(directory, entry.name)),
  )

const REMARKS = { rejected: 'Again, please.', iterated: 'Shorter, please.' }

/**
 * What a case compares: `turns` are the agents in the order they ran, `ran` the same in the order of their names, for those
 * that run side by side; the rest is `look`.
 */
export type Picture = Readonly<Record<string, unknown>>

/**
 * What there is to see in a task, for a case to compare. `root` holds the service's files, `worktree` the task's, `content`
 * the documents of its reviews; `turns` tells the agents in the order they ran.
 */
export function seenIn(task: {
  readonly db: PersistenceDb
  readonly taskId: string
  readonly root: string
  readonly worktree: string
  readonly content: ContentStore
  readonly turns: () => string[]
}) {
  const { db, taskId, root, worktree, content, turns } = task
  const row = async () => (await readTaskFixtures(db, { id: taskId }))[0]!
  const kinds = async () =>
    new Map(
      (JSON.parse((await row()).workflowSnapshot) as WorkflowDefinition).nodes.map((node) => [
        node.id,
        node.kind,
      ]),
    )
  const all = async (nodeId: string) =>
    (await readNodeRunFixtures(db, { $and: [{ taskId }, { nodeId }] })).sort(
      (a, b) => a.seq - b.seq,
    )
  /** What the runs of a node handed over on one port. */
  const handed = async (nodeRunId: string, portName: string) =>
    (await readNodeRunOutputFixtures(db, { nodeRunId })).find((port) => port.portName === portName)
      ?.content

  /** Turn by turn, what the agent of a node was given to read, and which questions and remarks it was told. */
  const told = async (nodeId: string) => {
    const { taskQuestions } = tablesOf(db)
    // From the table: the board shows no question of a task that is over.
    const asked = await db
      .select({ title: taskQuestions.questionTitle })
      .from(taskQuestions)
      .where(eq(taskQuestions.taskId, taskId))
    const heard = [
      ...new Set([...asked.map(({ title }) => title), ...Object.values(REMARKS)]),
    ].sort()
    return (await all(nodeId))
      .filter((run) => run.promptText !== null || run.promptPath !== null)
      .map((run) => run.promptText ?? readFileSync(join(root, 'runs', run.promptPath!), 'utf8'))
      .map((prompt) =>
        [
          [...prompt.matchAll(/<<(\w+)=\[([\s\S]*?)\]>>/g)]
            .map(([, port, value]) => `${port}=${plain(value!)}`)
            .join(' '),
          ...heard.filter((words) => prompt.includes(words)),
        ].join(' | '),
      )
  }
  /** Run by run, how a wrapper ended, why it ran, and what it handed over. A loop writes that after every round; it counts at the end. */
  const opened = async (nodeId: string, port: string) =>
    await Promise.all(
      (await all(nodeId)).map(async (run) => {
        const over = run.status === 'done' || run.supersededByReview !== null
        const value = over ? await handed(run.id, port) : undefined
        return [
          ...(run.iteration === 0 ? [] : [`#${run.iteration}`]),
          run.status,
          value === undefined ? run.rerunCause : `${run.rerunCause}: ${plain(value)}`,
        ].join(' ')
      }),
    )
  /** One thing by its name: the state of the task, its text files, an agent (what it was told) or a wrapper (its runs). */
  const look = async (name: string) => {
    if (name === 'task') return (await row()).status
    if (name === 'files') return plain(textFiles(worktree).join(' '))
    const kind = (await kinds()).get(name)
    if (kind === 'agent-single') return await told(name)
    return await opened(name, kind === 'wrapper-git' ? 'git_diff' : 'out')
  }
  return {
    kinds,
    all,
    newest: async (nodeId: string) => (await all(nodeId)).at(-1)!,
    /** Every run of these nodes in the order they were made: node, round, state and why it ran. */
    runs: async (...nodeIds: string[]) =>
      (await readNodeRunFixtures(db, { taskId }))
        .filter((run) => nodeIds.includes(run.nodeId))
        .sort((a, b) => a.seq - b.seq)
        .map((run) => `${run.nodeId}#${run.iteration} ${run.status} ${run.rerunCause}`),
    /** What each turn of an agent handed over. */
    said: async (nodeId: string) =>
      (await Promise.all((await all(nodeId)).map((run) => handed(run.id, 'out')))).flatMap(
        (text) => (text === undefined ? [] : [plain(text)]),
      ),
    /** The commits of the task, by the files in each, and the files that are in none; in one of its repositories. */
    history: async (mount = '') => {
      const folder = join(worktree, mount)
      const { stdout: log } = await runGit(folder, [
        'log',
        '--format=tformat:>',
        '--name-only',
        '--no-renames',
        '--reverse',
      ])
      const { stdout: open } = await runGit(folder, ['status', '--short'])
      const [, , ...commits] = log.split('>').map((commit) => plain(commit))
      return { commits, open: plain(open.replaceAll('?? ', '')) }
    },
    /** What the reviewer was shown, version by version, and what became of it. */
    documents: async () => {
      const { docVersions } = tablesOf(db)
      const versions = await db.select().from(docVersions).where(eq(docVersions.taskId, taskId))
      return await Promise.all(
        versions
          .sort((a, b) => (a.id < b.id ? -1 : 1))
          .map(
            async (version) =>
              `${plain(await readReviewFixture(db, root, version, content))} ${version.decision}`,
          ),
      )
    },
    look,
    /** Compares everything that `picture` names. The task is done unless it says otherwise. */
    shows: async (picture: Picture) => {
      const expected = { task: 'done', ...picture }
      const actual: Record<string, unknown> = {}
      for (const name of Object.keys(expected))
        actual[name] =
          name === 'turns'
            ? turns().join(' ')
            : name === 'ran'
              ? turns().sort().join(' ')
              : await look(name)
      expect(actual).toEqual(expected)
    },
  }
}

type Columns = NonNullable<TurnsTask['columns']>
type AgentIds = Readonly<Record<string, string>>

/** What there is about an agent that hands over a list, one line for each item. */
export const LISTS = { outputKinds: { out: 'list<string>' } }

/** Until the gate of this node is open, for a case that acts while something beside it is at work. */
export async function isOpen(f: Scene, gate: string): Promise<void> {
  while (!(await f.statuses(gate)).some((status) => status.startsWith('awaiting_')))
    await Bun.sleep(20) // sleep-ok: the scheduler opens it, there is nothing to await here
}

/**
 * Every merge into this folder fails until the function that comes back is called: something holds its index, as a git
 * program does that was killed.
 */
export async function jam(folder: string): Promise<() => void> {
  const { stdout } = await runGit(folder, ['rev-parse', '--git-path', 'index.lock'])
  const lock = resolve(folder, stdout.trim())
  writeFileSync(lock, '')
  return () => rmSync(lock)
}

/** A node `call`, which is told what `box` has changed: it runs another workflow, a task of its own in which `worker` works. */
export const CALLS_ANOTHER = () => ({
  nodes: [{ id: 'call', kind: 'call-workflow', workflowName: 'called' }],
  edges: [edge('m1', ['box', 'git_diff'], ['call', 'req'])],
})
/**
 * The columns of a task that has such a node: the other workflow, which hands over as `report` what its agent says. `beside`:
 * who else works in it.
 */
export const theOtherWorkflow =
  (db: PersistenceDb, beside: Plan = { agents: {} }) =>
  async (agents: AgentIds): Promise<Columns> => {
    const id = newId()
    const { nodes, edges, ...rest } = workflowOf(beside)(agents)
    const definition = migrateWorkflowDefinitionToLatest({
      ...rest,
      nodes: [
        ...nodes,
        agentNode('worker', agents),
        {
          id: 'out2',
          kind: 'output',
          ports: [{ name: 'report', bind: { nodeId: 'worker', portName: 'out' } }],
        } as WorkflowNode,
      ],
      edges: [...edges, edge('c1', ['in1', 'req'], ['worker', 'req'])],
    })
    await workflowFixture(db, { id, name: 'called', definition: JSON.stringify(definition) })
    return {
      refClosureJson: JSON.stringify({ workflows: { called: { id, version: 1, definition } } }),
    }
  }
/**
 * Tells `call` at once that the other task is over, until the function that comes back is called. Without it the node would
 * notice by looking every twenty seconds. The complete application of the other engine tells it by itself, or it looks.
 */
export const tellsTheCaller = (provider: ProviderHarness): (() => void) =>
  provider.applicationBinding.provider === 'sqlite'
    ? installTaskLifecycleAfterCommitTestPump(provider.db, {
        onExecutionWatch: (db, taskId, status) => testTaskTerminalWatch(db).notify(taskId, status),
      })
    : () => {}

export type Scene = Awaited<ReturnType<ReturnType<typeof wrapperScenes>>>
/** Call inside a `describe`. A scene starts a task and drives it until it first stops. */
export function wrapperScenes(provider: ProviderHarness) {
  const start = taskTurns(provider)
  return async function scene(
    plan: Plan,
    script: Script,
    more: {
      /** What else there is about an agent. */
      readonly agents?: Readonly<Record<string, Parameters<typeof seedAgent>[3]>>
      /** More columns of the task; as a function of the agents' ids when they name one. */
      readonly columns?: Columns | ((agents: AgentIds) => Promise<Columns>)
    } & Pick<TurnsTask, 'mounts' | 'repository' | 'unstarted' | 'retries'> = {},
  ) {
    let agents: AgentIds = {}
    const { agents: aboutAgents, columns = {}, ...task } = more
    const f = await start(
      script,
      ['out'],
      async (seeded) => {
        agents = seeded
        return {
          ...task,
          snapshot: workflowOf(plan)(agents),
          columns: typeof columns === 'function' ? await columns(agents) : columns,
        }
      },
      aboutAgents,
    )
    const seen = seenIn(f)
    const { db, taskId, root } = f
    const choices = async (reviewNodeRunId: string, accepts: readonly number[]) => {
      const { docVersions } = tablesOf(db)
      const shown = await db
        .select()
        .from(docVersions)
        .where(eq(docVersions.reviewNodeRunId, reviewNodeRunId))
      return shown.map(({ id, itemIndex }) => ({
        docVersionId: id,
        selection: accepts.includes(itemIndex!) ? ('accepted' as const) : ('not_accepted' as const),
      }))
    }
    const decide = async (
      decision: 'approved' | 'iterated' | 'rejected' = 'approved',
      reviewId?: string,
      /** Of a list: which of its documents are accepted, by their number from 0. Unless it is said, what was chosen before holds. */
      accepts?: readonly number[],
    ) => {
      // The wrappers around the review wait for a review as well.
      const kinds = await seen.kinds()
      const waiting = (await readNodeRunFixtures(db, { taskId })).find(
        (run) =>
          run.status === 'awaiting_review' &&
          kinds.get(run.nodeId) === 'review' &&
          (reviewId === undefined || run.nodeId === reviewId),
      )
      expect(waiting, 'a document waits for a decision').toBeDefined()
      await submitReviewDecision(
        withO2Closure({
          db,
          appHome: root,
          content: f.content,
          nodeRunId: waiting!.id,
          decision,
          expectedReviewIteration: waiting!.reviewIteration ?? 0,
          ...(accepts === undefined ? {} : { selections: await choices(waiting!.id, accepts) }),
          ...(decision === 'rejected' ? { rejectReason: REMARKS.rejected } : {}),
          ...(decision === 'iterated'
            ? { comments: [{ commentText: REMARKS.iterated, anchorRequest: { quote: 'doc' } }] }
            : {}),
        }),
      )
      await f.goOn()
    }
    return {
      ...f,
      ...seen,
      /** Gives the question of an agent to `nodeId`, answers it and sends it; the task goes on. */
      hand: async (nodeId: string, title = ASKED) => {
        await f.giveTo(nodeId, title)
        await f.answer('continue', title)
        await f.sendStaged()
        await f.goOn()
      },
      /**
       * Presses 重试节点 on the newest run of a node, or on that with this number from 0, with or without the nodes that
       * follow; the task goes on.
       */
      retry: async (nodeId: string, how: 'alone' | 'with what follows', run = -1) => {
        const { id } = (await seen.all(nodeId)).at(run)!
        await createRetryEngine(db, { appHome: root, isActive: () => false }).retry({
          taskId,
          nodeRunId: id,
          cascade: how === 'with what follows',
        })
        await f.goOn(true)
      },
      /** Presses 取消. */
      cancel: () => cancelViaEngine(db, taskId),
      /** Decides about the document that waits; the task goes on. */
      decide,
      /** Somebody changes the workflow to this one, and a person brings the task up to date with it, which then goes on. */
      sync: (now: Plan) => f.sync(workflowOf(now)(agents)),
      /** The hourly clean-up, which removes the folders of nodes that nobody needs any more. */
      cleanUp: async () =>
        await workspaceMaintenanceForTest(db, root).runGcPhase({
          phase: 'iso',
          activeTaskIds: [],
          gitCloneTimeoutMs: 60_000,
          now: Date.now(),
          worktreeAutoGc: { enabled: true },
        }),
      /** A person settles every merge that waits, by writing these files. */
      settle: (files: Readonly<Record<string, string>>) => {
        const places = toSettle(root)
        expect(places.length, 'a merge waits for a person').toBeGreaterThan(0)
        for (const place of places)
          for (const [file, text] of Object.entries(files)) writeFileSync(join(place, file), text)
      },
      /** Leaves of the progress of a wrapper's newest run what version 0.20.1 would have stored. */
      storedAsBefore: async (nodeId: string) => {
        const run = await seen.newest(nodeId)
        const progress = JSON.parse(run.wrapperProgressJson!) as Record<string, unknown>
        for (const key of ['listed', 'start', 'structure', 'handedOver', 'merging'])
          delete progress[key]
        // A git wrapper that waited kept the state of the first repository only.
        if (run.status.startsWith('awaiting_')) {
          progress.phase = 'awaiting'
          delete progress.baselines
          delete progress.preDirtyByRepo
        }
        await patchNodeRunFixture(db, { id: run.id }, { wrapperProgressJson: progress })
      },
      /** What an open wrapper reads has run again since it was opened: version 0.20.1 did not wait for the wrapper. */
      hasReadAnEarlierRun: async (nodeId: string, of: string) => {
        const { id } = await seen.newest(nodeId)
        const consumedEdges = [{ producerNodeId: of, producerRunId: newId() }]
        await patchNodeRunFixture(db, { id }, { consumedEdges })
      },
      /** How many merges wait for a person. */
      unsettled: () => toSettle(root).length,
      jam,
      /** Takes the folders of all nodes away. */
      loseFolders: async () => {
        rmSync(join(root, 'iso', taskId), { recursive: true })
        await runGit(f.worktree, ['worktree', 'prune'])
      },
    }
  }
}
