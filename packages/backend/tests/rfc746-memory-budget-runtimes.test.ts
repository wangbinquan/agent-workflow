// RFC-746 C1 — the memory budget as the two runtimes really receive it. A run is started with the stand-in programs; what
// is looked at is what they were handed: OpenCode's one environment variable, and the system prompt file of Claude Code.
//
// What these cases catch: the setting read everywhere but in the prompt of one of the two; a limit that holds for the raw
// text and not for the JSON text in the variable (the program does not start then); an agent that gets other memories
// because it runs on the other runtime; a run record that lists memories the model never saw. That a change takes effect
// with the next run, and not only after a restart, is held by `rfc746-memory-injection-budget.test.ts`.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ulid } from 'ulid'
import type { Agent, Config } from '@agent-workflow/shared'
import {
  composeTaskMemorySnapshotPort,
  createMemoryInjectionBudgetSource,
} from '@/modules/memory/composition'
import { memoryBlockLimit } from '@/modules/memory/domain/injectionRendering'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { describeEachProvider } from './helpers/eachProvider'
import { sqliteMemoryInjectionQueries } from './helpers/memoryInjection'
import { nodeRunFixture, readNodeRunFixtures, taskFixture, workflowFixture } from './helpers/model'
import { runNode } from './helpers/runner'
import { withScopedEnv } from './helpers/scopedEnv'

const FIXTURES = resolve(import.meta.dir, 'fixtures')
const BEGIN = '## Learned context (auto-injected, advisory)'
const END = '--- END INJECTED MEMORY ---'
const RUNTIMES = ['opencode', 'claude-code'] as const

const agent = {
  id: ulid(),
  name: 'budget-agent',
  description: '',
  outputs: ['summary'],
  syncOutputsOnIterate: true,
  permission: {},
  skills: [],
  dependsOn: [],
  mcp: [],
  plugins: [],
  frontmatterExtra: {},
  bodyMd: 'You are the agent of these cases.',
  schemaVersion: 1,
  createdAt: 1,
  updatedAt: 1,
} as Agent

/** The part of `text` from the first line of the memories to their last, or null when there are none. */
function memoriesIn(text: string): string | null {
  const from = text.indexOf(BEGIN)
  return from < 0 ? null : text.slice(from, text.indexOf(END) + END.length)
}

describeEachProvider('the memory budget in the prompt of a run', (harness) => {
  let db: PersistenceDb
  let home: string
  let taskId: string
  let configured: Pick<Config, 'memoryInjectionBudget'>
  let runs = 0

  beforeEach(async () => {
    db = harness.db
    configured = {}
    home = mkdtempSync(join(tmpdir(), 'aw-rfc746-budget-'))
    mkdirSync(join(home, 'worktree'))
    const workflowId = ulid()
    taskId = ulid()
    await workflowFixture(db, {
      id: workflowId,
      name: 'wf',
      definition: '{}',
      createdAt: 1,
      updatedAt: 1,
    })
    await taskFixture(db, {
      id: taskId,
      name: 'fixture-task',
      workflowId,
      workflowSnapshot: '{}',
      repoPath: '/tmp/repo',
      worktreePath: join(home, 'worktree'),
      baseBranch: 'main',
      branch: `agent-workflow/${taskId}`,
      status: 'running',
      inputs: '{}',
      startedAt: 1,
    })
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  async function approve(
    scopeType: 'agent' | 'global',
    title: string,
    bodyMd: string,
    createdAt: number,
  ): Promise<void> {
    await insertOne(db, tablesOf(db).memories, {
      id: ulid(),
      scopeType,
      scopeId: scopeType === 'agent' ? agent.id : null,
      title,
      bodyMd,
      tags: '[]',
      status: 'approved',
      sourceKind: 'manual',
      version: 1,
      approvedAt: 1,
      createdAt,
    })
  }

  /** One run of the task on `runtime`: the memories in its prompt, the same part as it was handed over, the stored list. */
  async function run(runtime: (typeof RUNTIMES)[number]) {
    const nodeRunId = ulid()
    const nodeId = `node-${++runs}`
    await nodeRunFixture(db, {
      id: nodeRunId,
      taskId,
      nodeId,
      status: 'pending',
      envelopeNonce: 'budgetnonce746',
    })
    const received = join(home, `received-${runs}`)
    // Each stand-in reads only its own names, and one run starts one of them.
    const result = await withScopedEnv(
      {
        MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'ok' }),
        MOCK_OPENCODE_EVENTS: '[]',
        MOCK_OPENCODE_CAPTURE_CONFIG_JSON_TO: received,
        OPENCODE_TEST_HOME: join(home, 'no-home'),
        MOCK_CLAUDE_OUTPUTS: JSON.stringify({ summary: 'ok' }),
        MOCK_CLAUDE_SESSION_ID: `budget-session-${runs}`,
        MOCK_CLAUDE_CAPTURE_SYSTEM_PROMPT_TO: received,
      },
      async () =>
        await runNode({
          memorySnapshots: composeTaskMemorySnapshotPort(),
          memoryInjectionQueries: sqliteMemoryInjectionQueries(
            db,
            createMemoryInjectionBudgetSource({ read: async () => configured }),
          ),
          taskId,
          nodeRunId,
          nodeId,
          agent,
          inputs: {},
          worktreePath: join(home, 'worktree'),
          templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId },
          skills: [],
          appHome: home,
          runtime,
          binaryOverride: [
            'bun',
            'run',
            join(FIXTURES, runtime === 'opencode' ? 'mock-opencode.ts' : 'mock-claude.ts'),
          ],
          db,
        }),
    )
    expect(result.status).toBe('done')
    const handed = readFileSync(received, 'utf8')
    const prompt =
      runtime === 'opencode'
        ? (JSON.parse(handed) as { agent: Record<string, { prompt: string }> }).agent[agent.name]!
            .prompt
        : handed
    const stored = (await readNodeRunFixtures(db, { id: nodeRunId }))[0]!.injectedMemories
    return {
      memories: memoriesIn(prompt),
      handedOver: memoriesIn(handed),
      stored:
        stored === null ? null : (JSON.parse(stored) as { title: string }[]).map((m) => m.title),
    }
  }

  const titlesIn = (memories: string | null) =>
    memories === null
      ? null
      : [...memories.matchAll(/^- \[(?:agent|global)\] (.+)$/gm)].map((match) => match[1]!)

  for (const runtime of RUNTIMES) {
    test(`${runtime}: a budget changed between two runs of one task is in the second prompt, and 0 empties the scope`, async () => {
      await approve('agent', 'for this agent', 'agent body', 2)
      await approve('global', 'for everybody', 'global body', 1)

      const first = await run(runtime)
      expect(titlesIn(first.memories)).toEqual(['for this agent', 'for everybody'])
      expect(first.stored).toEqual(['for this agent', 'for everybody'])

      configured = { memoryInjectionBudget: { agent: 100, workflow: 0, repo: 0, global: 0 } }
      const second = await run(runtime)
      expect(titlesIn(second.memories)).toEqual(['for this agent'])
      expect(second.stored).toEqual(['for this agent'])

      configured = {
        memoryInjectionBudget: { agent: 0, workflow: 0, repo: 0, repoGroup: 0, global: 0 },
      }
      expect(await run(runtime)).toEqual({ memories: null, handedOver: null, stored: null })
    }, 60_000)
  }

  test('everything at 8000 with long Chinese memories: the variable holds at most the limit, and both runtimes get the same text', async () => {
    const body = '改动数据库结构之前先写好回滚步骤，再写升级步骤；两步都要跑过。\n'.repeat(20)
    for (let index = 0; index < 40; index++) {
      await approve('agent', `agent ${index}`, body, 1_000 - index)
      await approve('global', `global ${index}`, body, 1_000 - index)
    }
    configured = {
      memoryInjectionBudget: {
        agent: 8000,
        workflow: 8000,
        repo: 8000,
        repoGroup: 8000,
        global: 8000,
      },
    }
    const opencode = await run('opencode')
    const claude = await run('claude-code')

    const limit = memoryBlockLimit(process.platform)
    const taken =
      limit.unit === 'characters'
        ? opencode.handedOver!.length
        : Buffer.byteLength(opencode.handedOver!, 'utf8')
    expect(taken).toBeLessThanOrEqual(limit.max)
    // Cut, but not by more than the one memory that did not fit any more.
    const oneMemory =
      limit.unit === 'characters'
        ? JSON.stringify(body).length + 200
        : Buffer.byteLength(JSON.stringify(body), 'utf8') + 200
    expect(taken).toBeGreaterThan(limit.max - oneMemory)
    expect(opencode.stored!.length).toBeLessThan(80)

    expect(titlesIn(opencode.memories)).toEqual(opencode.stored!)
    expect(claude).toEqual({
      memories: opencode.memories,
      handedOver: opencode.memories,
      stored: opencode.stored,
    })
  }, 60_000)
})
