// What the tasks of the restart cases look like (`restartScene.ts` runs them): the workflows, the workgroups, and how a
// case finds its way in them.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { WorkflowDefinition, WorkgroupRuntimeConfig } from '@agent-workflow/shared'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import { buildWorkgroupHostSnapshot } from '@/modules/task-execution/domain/workgroupRuntimeConfig'
import { getSessionTree } from '@/modules/task-execution/infrastructure/sessionTreeRead'
import { createTaskExecutionOwnReadModels } from '@/modules/task-execution/infrastructure/taskExecutionReadModels'
import { runGit } from '@/platform/execution/local/gitProcess'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { eventually } from './eventually'
import { readNodeRunOutputFixtures } from './model'
import type { RestartScene, RestartSceneSpec, SceneAgent } from './restartScene'

export const definition = (parts: {
  readonly inputs?: readonly unknown[]
  readonly nodes: readonly unknown[]
  readonly edges?: readonly unknown[]
}) => ({ $schema_version: 4, inputs: [], edges: [], ...parts }) as unknown as WorkflowDefinition

/** An edge between two ports, `<node>.<port>`. */
export const edge = (from: string, to: string) => {
  const end = (text: string) => {
    const [nodeId, portName] = text.split('.')
    return { nodeId, portName }
  }
  return { id: `${from}-${to}`, source: end(from), target: end(to) }
}

/** Which of the works belongs to the only run of this node: its directory is named after it. */
export async function workOf(f: RestartScene, nodeId: string): Promise<number> {
  const [run] = await f.runs(nodeId)
  for (let index = 0; index < f.work.count(); index += 1)
    if ((await f.work.started(index)).directory.includes(run!.id)) return index
  throw new Error(`${nodeId} is not at work`)
}

export async function write(
  f: RestartScene,
  index: number,
  files: Readonly<Record<string, string>>,
): Promise<void> {
  const { directory } = await f.work.started(index)
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, name)), { recursive: true })
    writeFileSync(join(directory, name), text)
  }
}

export const inTask = (f: RestartScene, file: string, text: string) =>
  eventually(
    async () => f.inTask(file),
    (now) => now?.includes(text) === true,
    { what: `${file} has reached the task`, timeoutMs: 20_000 },
  )

/** Waits until the last run of the node has this status. */
export const runIs = (f: RestartScene, nodeId: string, status: string) =>
  eventually(
    async () => (await f.runs(nodeId)).at(-1)?.status,
    (now) => now === status,
    { what: `${nodeId} is ${status}`, timeoutMs: 20_000 },
  )

/** Waits until the change of the node's last run is in the worktree it was made for. */
export const isMerged = (f: RestartScene, nodeId: string) =>
  eventually(
    async () => (await f.runs(nodeId)).at(-1)?.mergeState,
    (state) => state === 'merged',
    { what: `the change of ${nodeId} is merged`, timeoutMs: 20_000 },
  )

/** The nodes of the task, each with how its runs ended; the agents that merge or commit are left out. */
export async function outcomes(f: RestartScene): Promise<Record<string, string[]>> {
  const byNode: Record<string, string[]> = {}
  for (const run of await f.runs())
    if (run.parentNodeRunId === null)
      (byNode[run.nodeId] ??= []).push(`${run.status} ${run.mergeState}`)
  return byNode
}

/** The session of each run of this node, and the one whose conversation the page shows for it. */
export async function conversations(f: RestartScene, nodeId: string) {
  const prompts = composeNodeRunPromptOperations(
    createFileNodeRunPromptContent(join(f.root, 'runs')),
  )
  const { sessions } = createTaskExecutionOwnReadModels(f.db)
  return Promise.all(
    (await f.runs(nodeId)).map(async (run) => ({
      session: run.opencodeSessionId,
      shown: (await getSessionTree(sessions, f.taskId, run.id, {}, prompts)).tree.sessionId,
    })),
  )
}

export const outputs = async (f: RestartScene, nodeId: string) =>
  Object.fromEntries(
    (
      await Promise.all(
        (await f.runs(nodeId)).map((run) => readNodeRunOutputFixtures(f.db, { nodeRunId: run.id })),
      )
    )
      .flat()
      .map(({ portName, content }) => [portName, content]),
  )

export async function restart(
  f: RestartScene,
  service: { stop(): Promise<void> },
): Promise<Awaited<ReturnType<RestartScene['service']>>> {
  await service.stop()
  const next = await f.service()
  await next.start()
  return next
}

/** What a hosted release before 2026-12 did when it stopped, although the process went on: the workspace is gone. */
export async function removeWorkspace(f: RestartScene, directory: string): Promise<void> {
  const git = async (...args: string[]) =>
    (await runGit(join(f.root, 'repos', 'repo'), args)).stdout.split('\n').filter(Boolean)
  await git('worktree', 'remove', '--force', directory)
  rmSync(directory, { recursive: true, force: true })
  for (const ref of await git('for-each-ref', '--format=%(refname)', 'refs/agent-workflow/iso'))
    await git('update-ref', '-d', ref)
}

/** What a second node that changes `notes.md` may be: its merge meets the change of the first. */
export const conflicting: Readonly<
  Record<string, (agent: SceneAgent, heldScript: string) => readonly unknown[]>
> = {
  'an agent': (agent) => [{ id: 'b', kind: 'agent-single', ...agent('writer') }],
  'a script': (_agent, script) => [
    { id: 'b', kind: 'script', language: 'bash', script, readonly: false },
  ],
  'a git wrapper': (agent) => [
    { id: 'b', kind: 'agent-single', ...agent('writer') },
    { id: 'wrapper', kind: 'wrapper-git', nodeIds: ['b'] },
  ],
  'a loop': (agent) => [
    { id: 'b', kind: 'agent-single', ...agent('writer') },
    loopOver('b', ['b']),
  ],
}

/** A loop that ends once `last` answers `STOP`. */
export const loopOver = (last: string, nodeIds: readonly string[]) => ({
  id: 'wrapper',
  kind: 'wrapper-loop',
  nodeIds,
  maxIterations: 3,
  continueOnMaxIterations: false,
  exitCondition: { kind: 'port-equals', nodeId: last, portName: 'summary', value: 'STOP' },
  outputBindings: [],
})

export const twoWriters = (second: keyof typeof conflicting): RestartSceneSpec => ({
  agents: { writer: {} },
  definition: (agent, script) =>
    definition({
      nodes: [
        { id: 'a', kind: 'agent-single', ...agent('writer') },
        ...conflicting[second]!(agent, script),
      ],
    }),
})

/** What an agent may ask a person. */
export const question = {
  id: 'q1',
  title: 'Which database?',
  kind: 'single',
  recommended: true,
  options: [
    {
      label: 'Postgres',
      description: 'as before',
      recommended: true,
      recommendationReason: 'known',
    },
    { label: 'MySQL', description: 'new', recommended: false, recommendationReason: '' },
  ],
}

/** Waits for the agent that is asked to resolve a conflict. */
export async function mergeAgent(f: RestartScene, index: number): Promise<number> {
  const { prompt } = await f.work.started(index)
  if (!prompt.includes('Resolve the following git merge conflicts'))
    throw new Error(`work ${index} is no merge agent`)
  return index
}

/** Ends the writers `a` and `b`; the second one's merge asks an agent. Returns that agent's number. */
export async function untilMergeAgent(f: RestartScene): Promise<number> {
  await f.work.started(1)
  const [a, b] = [await workOf(f, 'a'), await workOf(f, 'b')]
  await write(f, a, { 'notes.md': '# notes\n- a\n' })
  await write(f, b, { 'notes.md': '# notes\n- b\n', 'second.txt': 'by b\n' })
  f.work.finish(a, { summary: 'a' })
  await isMerged(f, 'a')
  f.work.finish(b, { summary: 'STOP' })
  return await mergeAgent(f, 2)
}

export async function mergeBoth(f: RestartScene, merger: number): Promise<void> {
  await write(f, merger, { 'notes.md': '# notes\n- a\n- b\n' })
  f.work.finish(merger, { resolution: 'both' })
}

/** A person writes this text into `notes.md` of every place the merge agent left a conflict in. */
export async function resolveByHand(f: RestartScene, text: string): Promise<void> {
  const listed = (await runGit(join(f.root, 'repos', 'repo'), ['worktree', 'list', '--porcelain']))
    .stdout
  const places = [...listed.matchAll(/^worktree (.*\/resolve-[^/\n]*)$/gm)].map(([, path]) => path!)
  if (places.length === 0) throw new Error('nobody left a conflict')
  for (const place of places) writeFileSync(join(place, 'notes.md'), text)
}

type Mode = 'leader_worker' | 'free_collab'

interface SquadOptions extends Partial<WorkgroupRuntimeConfig> {
  /** Members that are persons; without one nobody in the group may ask a question. */
  readonly people?: readonly string[]
}

const squad = (
  mode: Mode,
  agent: SceneAgent,
  members: readonly string[],
  { people = [], ...more }: SquadOptions,
): WorkgroupRuntimeConfig =>
  ({
    workgroupId: 'wg1',
    workgroupName: 'squad',
    mode,
    leaderMemberId: mode === 'leader_worker' ? 'm-lead' : null,
    switches: { shareOutputs: true, directMessages: false, blackboard: false },
    maxRounds: 10,
    completionGate: false,
    instructions: 'be kind',
    goal: 'fix payments',
    members: [
      ...members.map((name) => ({ name, memberType: 'agent', ...agent(name), userId: null })),
      ...people.map((name) => ({
        name,
        memberType: 'human',
        agentId: null,
        agentName: null,
        userId: name,
      })),
    ].map(({ name, ...member }) => ({
      ...member,
      id: `m-${name}`,
      displayName: name,
      roleDesc: 'x',
    })),
    ...more,
  }) as WorkgroupRuntimeConfig

export const workgroup = (
  mode: Mode,
  members: readonly string[],
  open: readonly string[] = [],
  more: SquadOptions = {},
): RestartSceneSpec => ({
  agents: Object.fromEntries(members.map((name) => [name, { outputs: '[]' }])),
  definition: (agent) => buildWorkgroupHostSnapshot(squad(mode, agent, members, more)),
  task: (agent) => ({
    workgroupId: 'wg1',
    workgroupConfigJson: JSON.stringify(squad(mode, agent, members, more)),
  }),
  async seed({ db, taskId }) {
    for (const title of open)
      await insertOne(db, tablesOf(db).workgroupAssignments, {
        id: `card-${title}`,
        taskId,
        round: 0,
        source: 'self_claim',
        assigneeMemberId: null,
        title,
        briefMd: title,
        status: 'open',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
  },
})

/** A workflow whose only node calls such a group. Its persons are users then. */
export const callsAGroup = (
  mode: Mode,
  members: readonly string[],
  more: SquadOptions = {},
): RestartSceneSpec => ({
  agents: workgroup(mode, members).agents,
  definition: () =>
    definition({
      nodes: [
        {
          id: 'call',
          kind: 'call-workgroup',
          workgroupName: 'squad',
          goalTemplate: 'fix payments',
        },
      ],
    }),
  task: (agent) => {
    const {
      workgroupId,
      workgroupName,
      members: listed,
      ...group
    } = squad(mode, agent, members, more)
    return {
      refClosureJson: JSON.stringify({
        workflows: {},
        workgroups: {
          squad: {
            id: workgroupId,
            version: 1,
            group: {
              ...group,
              id: workgroupId,
              name: workgroupName,
              description: '',
              outputContract: 'files',
              members: listed.map((member, sortOrder) => ({ ...member, sortOrder })),
              version: 1,
              schemaVersion: 1,
              createdAt: 1,
              updatedAt: 1,
            },
          },
        },
      }),
    }
  },
  async seed({ db }) {
    for (const id of more.people ?? [])
      await insertOne(db, tablesOf(db).users, {
        id,
        username: id,
        displayName: id,
        role: 'user',
        status: 'active',
        createdAt: 1,
        updatedAt: 1,
      })
  },
})

export const cards = async (f: RestartScene) =>
  (await f.db.select().from(tablesOf(f.db).workgroupAssignments))
    .map(({ title, status }) => `${title}: ${status}`)
    .sort()

/** What the leader answers: it goes on and hands out work, each `<member> <title>`. */
export const handsOut = (...work: readonly string[]) => ({
  wg_decision: JSON.stringify({ action: 'continue' }),
  wg_assignments: JSON.stringify(
    work.map((each) => {
      const [member, title] = each.split(' ')
      return { member, title, brief: `do ${title}` }
    }),
  ),
})

export const allDone = { wg_decision: JSON.stringify({ action: 'done', summary: 'all done' }) }

export const reports = (summary: string) => ({ wg_result: JSON.stringify({ summary }) })

/** Two shards and their aggregator; `beside` are writers outside the fan-out. */
export const fanOut = (beside: readonly string[] = []): RestartSceneSpec => ({
  agents: {
    writer: {},
    merger: { outputs: '["report"]', frontmatterExtra: '{"role":"aggregator"}' },
  },
  task: () => ({ inputs: JSON.stringify({ docs: 'alpha\nbeta' }) }),
  definition: (agent) =>
    definition({
      inputs: [{ kind: 'text', key: 'docs', label: 'docs' }],
      nodes: [
        { id: 'inp', kind: 'input', inputKey: 'docs' },
        ...beside.map((id) => ({ id, kind: 'agent-single', ...agent('writer') })),
        {
          id: 'fan',
          kind: 'wrapper-fanout',
          nodeIds: ['shard', 'aggregate'],
          inputs: [{ name: 'docs', kind: 'list<string>', isShardSource: true }],
        },
        { id: 'shard', kind: 'agent-single', ...agent('writer'), promptTemplate: 'Do {{doc}}' },
        {
          id: 'aggregate',
          kind: 'agent-single',
          ...agent('merger'),
          promptTemplate: 'Sum up {{items}}',
        },
      ],
      edges: [
        edge('inp.docs', 'fan.docs'),
        { ...edge('fan.docs', 'shard.doc'), boundary: 'wrapper-input' },
        edge('shard.summary', 'aggregate.items'),
      ],
    }),
})

/** Gives a repository a remote it can push to, `remote-<name of the repository>` beside it. */
export async function withRemote(
  directory: string,
  git: (args: string[]) => Promise<unknown>,
): Promise<void> {
  const remote = remoteOf(directory)
  mkdirSync(remote)
  await runGit(remote, ['init', '-q', '--bare', '-b', 'main'])
  await git(['remote', 'add', 'origin', remote])
  await git(['push', '-q', '-u', 'origin', 'main'])
}

const remoteOf = (repository: string) =>
  repository.replace(/([^/]+)$/, (_all, name: string) => `remote-${name}`)

/** What has reached the remote of a repository: the text of a file there, and the subjects of the task's commits. */
export async function published(f: RestartScene, file = 'notes.md', repository = 'repo') {
  const remote = remoteOf(join(f.root, 'repos', repository))
  const show = await runGit(remote, ['show', `${f.branch}:${file}`])
  const log = await runGit(remote, ['log', '--format=%s', `main..${f.branch}`])
  return {
    text: show.exitCode === 0 ? show.stdout : null,
    subjects: log.stdout.split('\n').filter((line) => line !== ''),
  }
}
