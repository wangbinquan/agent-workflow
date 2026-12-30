// RFC-746 D — a NUL (U+0000) that a program wrote: a script or an agent on its stderr, an agent in a question or in the
// value of a port.
//
// On PostgreSQL the statement that recorded such a text was refused itself. A script had failed, its run and its task
// stayed "running"; a cut through the middle of an emoji lost the script's own words; an agent whose work was done was
// killed for one byte on its stderr. On both engines a prompt with the character started no runtime, and a script that
// was to take it from an environment variable did not start. Every case here ends the same on both.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { WorkflowDefinition } from '@agent-workflow/shared'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider } from './helpers/eachProvider'
import {
  agentFixture,
  readClarifyRoundFixtures,
  readNodeRunFixtures,
  readNodeRunOutputFixtures,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import {
  createProviderTaskExecutionTestTopology,
  type ProviderTaskExecutionTestTopology,
} from './helpers/providerTaskExecutionTestTopology'
import { withScopedEnv } from './helpers/scopedEnv'
import { initializeTaskWorkspace } from './helpers/taskWorkspaceFixture'

const MOCK_OPENCODE = resolve(import.meta.dir, 'fixtures', 'mock-opencode.ts')
const EMOJI = '\u{1f600}'

type Edge = WorkflowDefinition['edges'][number]
const edge = (from: string, to: string, more: Partial<Edge> = {}): Edge => {
  const [sourceNode, sourcePort] = from.split('.') as [string, string]
  const [targetNode, targetPort] = to.split('.') as [string, string]
  return {
    id: `${from}-${to}`,
    source: { nodeId: sourceNode, portName: sourcePort },
    target: { nodeId: targetNode, portName: targetPort },
    ...more,
  }
}

const script = (id: string, body: string) => ({
  id,
  kind: 'script',
  language: 'bash',
  script: body,
  readonly: true,
})

describeEachProvider('RFC-746: text with a NUL from a program', (harness) => {
  describe('in a task', () => {
    let appHome = ''
    let worktreePath = ''
    let execution: ProviderTaskExecutionTestTopology | undefined

    beforeEach(async () => {
      appHome = mkdtempSync(join(tmpdir(), 'aw-rfc746-runs-'))
      worktreePath = join(appHome, 'wt')
      initializeTaskWorkspace(worktreePath)
      execution = await createProviderTaskExecutionTestTopology(harness, appHome)
    }, 60_000)
    afterEach(async () => {
      try {
        await execution?.dispose()
      } finally {
        execution = undefined
        rmSync(appHome, { recursive: true, force: true })
      }
    }, 60_000)

    async function agent(
      name: string,
      outputs: readonly string[],
      frontmatterExtra: Record<string, unknown> = {},
    ): Promise<{ readonly agentId: string; readonly agentName: string }> {
      const id = ulid()
      await agentFixture(harness.db, {
        id,
        name,
        description: '',
        outputs: JSON.stringify(outputs),
        permission: '{}',
        skills: '[]',
        frontmatterExtra: JSON.stringify(frontmatterExtra),
        bodyMd: '',
      })
      return { agentId: id, agentName: name }
    }

    /** Runs a new task to its end, one attempt per node, and reads back what a page would show. */
    async function run(
      nodes: readonly Record<string, unknown>[],
      edges: readonly Edge[] = [],
      options: {
        /** What the person who starts the task gives, one path per line. */
        readonly files?: Record<string, string>
        readonly runtime?: string
      } = {},
    ) {
      const { db } = harness
      const inputs = options.files ?? {}
      const definition = {
        $schema_version: 4,
        inputs: Object.keys(inputs).map((key) => ({ kind: 'files', key, label: key })),
        nodes,
        edges,
      } as unknown as WorkflowDefinition
      const workflowId = ulid()
      const taskId = ulid()
      await workflowFixture(db, {
        id: workflowId,
        name: 'wf',
        definition: JSON.stringify(definition),
      })
      await taskFixture(db, {
        id: taskId,
        name: 'nul-task',
        workflowId,
        workflowSnapshot: JSON.stringify(definition),
        repoPath: worktreePath,
        worktreePath,
        baseBranch: 'main',
        branch: `agent-workflow/${taskId}`,
        status: 'pending',
        inputs: JSON.stringify(inputs),
        startedAt: Date.now(),
        executionLineageId: taskId,
        lineageSlotPathJson: JSON.stringify([
          { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
        ]),
      })
      await execution!.runTask({
        taskId,
        db,
        appHome,
        binaryOverride: ['bun', 'run', options.runtime ?? MOCK_OPENCODE],
        maxConcurrentNodes: 1,
        maxConcurrentScriptNodes: 1,
        defaultNodeRetries: 0,
        sessionRestartBudget: 0,
      })
      const [task] = await readTaskFixtures(db, { id: taskId })
      const runs = await readNodeRunFixtures(db, { taskId })
      const only = (nodeId: string) => {
        const found = runs.filter((row) => row.nodeId === nodeId)
        expect([nodeId, found.length]).toEqual([nodeId, 1])
        return found[0]!
      }
      const port = async (nodeId: string, portName: string) =>
        (await readNodeRunOutputFixtures(db, { nodeRunId: only(nodeId).id })).find(
          (row) => row.portName === portName,
        )?.content
      return { taskId, task: task!, runs, only, port }
    }

    const promptsSent = (path: string) =>
      readFileSync(path, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { readonly agent: string; readonly prompt: string })

    for (const exitCode of [0, 1]) {
      test(`a script that writes one to stderr and exits with ${exitCode} ends, and its line is kept`, async () => {
        const { task, only } = await run([
          script('sc', `printf 'boom\\0bang\\n' >&2; echo ok; exit ${exitCode}`),
        ])
        const row = only('sc')
        expect([task.status, row.status]).toEqual(
          exitCode === 0 ? ['done', 'done'] : ['failed', 'failed'],
        )
        if (exitCode === 1) {
          expect(row.errorMessage).toContain('boom\ufffdbang')
          expect(task.errorSummary).toContain('boom\ufffdbang')
        }
        const { nodeRunEvents } = tablesOf(harness.db)
        const lines = await harness.db
          .select({ kind: nodeRunEvents.kind, payload: nodeRunEvents.payload })
          .from(nodeRunEvents)
          .where(eq(nodeRunEvents.nodeRunId, row.id))
        // The log is JSON that no database looks into, so it keeps the line as it was written.
        expect(
          lines
            .filter((event) => event.kind === 'stderr')
            .map((event) => (JSON.parse(event.payload) as { line: string }).line),
        ).toEqual(['boom\0bang'])
      }, 60_000)
    }

    test('a script whose last words are cut through an emoji fails with the rest of them', async () => {
      // The last 2,000 characters are kept. The emoji counts as two, and the cut leaves its second half. The program that
      // starts a script writes a line of its own to the same stream first; if it came last, its line break would stay and
      // the cut would fall one character further on, so the script gives it a moment.
      const { task, only } = await run([
        script(
          'sc',
          `sleep 1; printf '\\360\\237\\230\\200' >&2; head -c 1999 /dev/zero | tr '\\0' x >&2; exit 1`,
        ),
      ])
      expect([task.status, only('sc').status]).toEqual(['failed', 'failed'])
      expect(only('sc').errorMessage).toBe(`\ufffd${'x'.repeat(1999)}`)
    }, 60_000)

    test('a script gets the value of a port with one as a file, byte for byte', async () => {
      const { task, port } = await run(
        [
          script('first', `printf 'a\\0b'`),
          script(
            'second',
            `if [ -n "\${AW_PORT_IN+set}" ]; then echo inline; else tr '\\0' '@' < "$AW_PORT_FILE_IN"; fi`,
          ),
        ],
        [edge('first.stdout', 'second.in')],
      )
      expect(task.status).toBe('done')
      expect(await port('first', 'stdout')).toBe('a\0b')
      expect((await port('second', 'stdout'))?.trim()).toBe('a@b')
    }, 60_000)

    test('an agent that writes one to stderr and does its work is done', async () => {
      // An environment variable cannot hold the character, so a small program writes it and then becomes the mock.
      const runtime = join(appHome, 'noisy-runtime.ts')
      writeFileSync(
        runtime,
        [
          `import { writeSync } from 'node:fs'`,
          `writeSync(2, 'boom\\0bang\\n')`,
          `await import(${JSON.stringify(pathToFileURL(MOCK_OPENCODE).href)})`,
          '',
        ].join('\n'),
      )
      const writer = await agent('writer', ['summary'])
      const { task, only, port } = await withScopedEnv(
        { MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'finished' }) },
        () => run([{ id: 'a', kind: 'agent-single', ...writer }], [], { runtime }),
      )
      expect([task.status, task.errorMessage ?? null]).toEqual(['done', null])
      expect(only('a').status).toBe('done')
      expect(await port('a', 'summary')).toBe('finished')
    }, 60_000)

    test('an agent whose last words are cut through an emoji fails with the rest of them', async () => {
      // One line of stderr is cut after 320 characters.
      const writer = await agent('writer', ['summary'])
      const { task, only } = await withScopedEnv(
        {
          MOCK_OPENCODE_STDERR: `${'x'.repeat(319)}${EMOJI} and more`,
          MOCK_OPENCODE_EXIT_CODE: '1',
        },
        () => run([{ id: 'a', kind: 'agent-single', ...writer }]),
      )
      expect([task.status, only('a').status]).toEqual(['failed', 'failed'])
      expect(only('a').errorMessage).toContain(`${'x'.repeat(319)}\ufffd…`)
    }, 60_000)

    for (const place of ['title', 'option'] as const) {
      test(`an agent that asks with one in the ${place} waits for an answer`, async () => {
        const asker = await agent('asker', ['design'])
        const { taskId, task } = await withScopedEnv(
          {
            MOCK_OPENCODE_CLARIFY_BODY: JSON.stringify({
              questions: [
                {
                  id: 'q1',
                  title: place === 'title' ? 'which\0one' : 'which one',
                  kind: 'single',
                  options: [place === 'option' ? 'left\0side' : 'left side', 'right side'],
                },
              ],
            }),
          },
          () =>
            run(
              [
                { id: 'd', kind: 'agent-single', ...asker },
                { id: 'c', kind: 'clarify', title: 'Clarify' },
              ],
              [edge('d.__clarify__', 'c.questions'), edge('c.answers', 'd.__clarify_response__')],
            ),
        )
        expect([task.status, task.errorMessage ?? null]).toEqual(['awaiting_human', null])
        const [round] = await readClarifyRoundFixtures(harness.db, { taskId })
        expect(JSON.parse(round!.questionsJson)).toMatchObject([
          {
            title: place === 'title' ? 'which\ufffdone' : 'which one',
            options: [
              { label: place === 'option' ? 'left\ufffdside' : 'left side' },
              { label: 'right side' },
            ],
          },
        ])
      }, 60_000)
    }

    test('an agent is started with a prompt that quotes one, and the value it quotes stays exact', async () => {
      const writer = await agent('writer', ['summary'])
      const reader = await agent('reader', ['verdict'])
      const sent = join(appHome, 'prompts.jsonl')
      const { task, port } = await withScopedEnv(
        {
          MOCK_OPENCODE_CAPTURE_ARGV_TO: sent,
          MOCK_OPENCODE_OUTPUTS_BY_AGENT: JSON.stringify({
            writer: { summary: 'a\0b' },
            reader: { verdict: 'read' },
          }),
        },
        () =>
          run(
            [
              { id: 'w', kind: 'agent-single', ...writer },
              { id: 'r', kind: 'agent-single', ...reader, promptTemplate: 'Check {{summary}}' },
            ],
            [edge('w.summary', 'r.summary')],
          ),
      )
      expect([task.status, task.errorMessage ?? null]).toEqual(['done', null])
      expect(await port('w', 'summary')).toBe('a\0b')
      expect(await port('r', 'verdict')).toBe('read')
      const prompt = promptsSent(sent).find((row) => row.agent === 'reader')!.prompt
      expect(prompt).toContain('a\ufffdb')
      expect(prompt).not.toContain('\0')
    }, 60_000)

    test('a list with one in a path is worked through item by item, and the aggregator gets every result', async () => {
      // A path is the name of its shard. The aggregator looks the shards up by name again: were only the stored name
      // cleaned, it would find nothing for this one and merge the rest without a word.
      const worker = await agent('worker', ['result'])
      const merger = await agent('merger', ['result'], {
        role: 'aggregator',
        outputWrapperPortNames: { result: 'final' },
      })
      const sent = join(appHome, 'prompts.jsonl')
      const { task, runs, port } = await withScopedEnv(
        {
          MOCK_OPENCODE_CAPTURE_ARGV_TO: sent,
          MOCK_OPENCODE_OUTPUTS_BY_AGENT: JSON.stringify({
            worker: { result: 'one-result' },
            merger: { result: 'merged' },
          }),
        },
        () =>
          run(
            [
              { id: 'inp', kind: 'input', inputKey: 'docs' },
              {
                id: 'fan',
                kind: 'wrapper-fanout',
                nodeIds: ['inner', 'merge'],
                inputs: [{ name: 'docs', kind: 'list<path<*>>', isShardSource: true }],
              },
              { id: 'inner', kind: 'agent-single', ...worker, promptTemplate: 'Process {{doc}}' },
              { id: 'merge', kind: 'agent-single', ...merger, promptTemplate: 'Merge {{items}}' },
            ],
            [
              edge('inp.docs', 'fan.docs'),
              edge('fan.docs', 'inner.doc', { boundary: 'wrapper-input' }),
              edge('inner.result', 'merge.items'),
            ],
            { files: { docs: 'a\0b.md\nplain.md' } },
          ),
      )
      expect([task.status, task.errorMessage ?? null]).toEqual(['done', null])
      expect(
        runs
          .filter((row) => row.nodeId === 'inner')
          .map((row) => [row.shardKey, row.status])
          .sort(),
      ).toEqual([
        ['a\ufffdb.md', 'done'],
        ['plain.md', 'done'],
      ])
      expect(await port('fan', 'final')).toBe('merged')
      const prompts = promptsSent(sent)
      expect(
        prompts.filter((row) => row.agent === 'worker' && row.prompt.includes('a\ufffdb.md')),
      ).toHaveLength(1)
      const merge = prompts.find((row) => row.agent === 'merger')!.prompt
      expect(merge.split('one-result')).toHaveLength(3)
    }, 60_000)
  })
})
