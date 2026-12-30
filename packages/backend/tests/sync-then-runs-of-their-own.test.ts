// A task goes on after a sync of its workflow, also where a run starts that takes over from no other: a wrapper that starts
// anew, every node of its new body, another commit of the same node.
//
// An operation of a run (its isolated worktree, its process, its merge) is stored once per key and generation, and its
// generations are counted per family, by the slot path of the run. The path of such a run names the revision of the workflow;
// the key did not. After a sync the first operation was counted from 0 again under the key that had a 0 already, and was
// refused:
//   UNIQUE constraint failed: task_execution_effects.task_id, task_execution_effects.operation_key, …
// The task failed, and failed again whenever somebody continued it. What a node changed after the sync was not committed and
// not pushed, which only the log said.
//
// Until 2026-12-30 no test saw it: those of the sync never ran a node twice, those of the engine replaced the workflow of a
// task without its revision.
import { describe, expect, test } from 'bun:test'
import type { WorkflowDefinition } from '@agent-workflow/shared'
import { nodeRunLineageColumns } from '@/modules/task-execution/application/buildNodeRunMintRecord'
import { operationSlotKey } from '@/modules/task-execution/domain/executionEffect'
import {
  decodeLineageSlotPath,
  encodeLineageSlotPath,
  type LineageSlot,
} from '@/modules/task-execution/domain/executionIntent'
import { describeEachProvider } from './helpers/eachProvider'
import {
  standaloneDeployment,
  withRestartScene,
  type RestartScene,
  type RestartSceneSpec,
  type RestartService,
} from './helpers/restartScene'
import {
  definition,
  fanOut,
  loopOver,
  published,
  withRemote,
  write,
} from './helpers/restartWorkflows'

describe('the slot in the key of an operation', () => {
  const STARTED_WITH = 7
  const root: LineageSlot = {
    stableNodeKey: 'task-root',
    frozenOccurrenceKey: 'task',
    workflowRevision: STARTED_WITH,
  }
  /** What a run that takes over from no other is stored with, in a task whose workflow has this revision now. */
  const slotOf = (
    place: { nodeId: string; iteration: number; shardKey: string | null },
    workflowVersion: number,
    task: readonly LineageSlot[] = [root],
  ) =>
    nodeRunLineageColumns(
      { ...place, continuationSlotKey: null, lineageSlotPathJson: null },
      { lineageSlotPathJson: encodeLineageSlotPath(task), workflowVersion },
    )
  const keyOf = (slot: ReturnType<typeof slotOf>) =>
    operationSlotKey(slot.continuationSlotKey, decodeLineageSlotPath(slot.lineageSlotPathJson))
  const place = { nodeId: 'a', iteration: 1, shardKey: null }

  test('tells apart what the paths of the runs do', () => {
    const slots = ['a', 'b'].flatMap((nodeId) =>
      [0, 1].flatMap((iteration) =>
        [null, 's'].flatMap((shardKey) =>
          [STARTED_WITH, 8, 9].map((revision) => slotOf({ nodeId, iteration, shardKey }, revision)),
        ),
      ),
    )
    expect(new Set(slots.map((slot) => slot.lineageSlotPathJson)).size).toBe(slots.length)
    expect(new Set(slots.map(keyOf)).size).toBe(slots.length)
  })

  test('is the slot key alone at the revision the task was started with', () => {
    const own = slotOf(place, STARTED_WITH)
    expect(keyOf(own)).toBe(own.continuationSlotKey)
    // The task of a called workflow has the revision of its own workflow, not that of the workflow that calls it.
    const called: LineageSlot = {
      stableNodeKey: 'child-task',
      frozenOccurrenceKey: 'call',
      workflowRevision: 3,
    }
    const caller = { ...root, stableNodeKey: 'caller' }
    const inside = slotOf(place, 3, [root, caller, called])
    expect(keyOf(inside)).toBe(inside.continuationSlotKey)
  })
})

/** Somebody changes a title in the workflow, and brings the task up to date with it. */
async function sync(f: RestartScene, service: RestartService): Promise<void> {
  const version = await f.changeWorkflow(
    ({ nodes, ...rest }) =>
      ({
        ...rest,
        nodes: nodes.map((node, index) =>
          index === 0 ? { ...node, title: `changed ${Date.now()}` } : node,
        ),
      }) as WorkflowDefinition,
  )
  await service.sync(version)
}

describeEachProvider('a task goes on after its workflow was synced', (harness) => {
  const scene = (
    spec: RestartSceneSpec,
    run: (f: RestartScene, service: RestartService) => Promise<void>,
  ) =>
    withRestartScene(harness, standaloneDeployment, spec, async (f) => {
      const service = await f.service()
      await service.start()
      await run(f, service)
    })

  for (const [name, wrapper] of [
    ['a git wrapper', { id: 'wrapper', kind: 'wrapper-git', nodeIds: ['code'] }],
    ['a loop', loopOver('code', ['code'])],
  ] as const)
    test(`${name} starts anew, after one sync and after another`, async () => {
      const spec: RestartSceneSpec = {
        agents: { writer: {} },
        definition: (agent) =>
          definition({
            nodes: [{ id: 'code', kind: 'agent-single', ...agent('writer') }, wrapper],
          }),
      }
      await scene(spec, async (f, service) => {
        for (const attempt of [0, 1]) {
          await f.work.started(attempt)
          f.work.finish(attempt, null)
          expect(await f.settled()).toBe('failed')
          await sync(f, service)
        }
        await write(f, 2, { 'code.txt': 'written' })
        f.work.finish(2, { summary: 'STOP' })
        expect(await f.settled()).toBe('done')
        expect(f.inTask('code.txt')).toBe('written')
        expect((await f.runs('wrapper')).map((run) => run.status)).toEqual([
          'failed',
          'failed',
          'done',
        ])
      })
    }, 60_000)

  test('a fan-out runs a shard anew', async () => {
    await scene(fanOut(), async (f, service) => {
      await f.work.started(1)
      f.work.finish(0, null)
      f.work.finish(1, { summary: 'one of two' })
      expect(await f.settled()).toBe('failed')
      await sync(f, service)
      // The other one's answer is still good.
      await f.work.started(2)
      f.work.finish(2, { summary: 'the other one' })
      await f.work.started(3)
      f.work.finish(3, { report: 'both' })
      expect(await f.settled()).toBe('done')
      expect(f.work.count()).toBe(4)
    })
  }, 60_000)

  test('what a node changes next is committed and pushed as before', async () => {
    const spec: RestartSceneSpec = {
      agents: { writer: {} },
      repository: withRemote,
      task: () => ({ autoCommitPush: true }),
      definition: (agent) =>
        definition({ nodes: [{ id: 'code', kind: 'agent-single', ...agent('writer') }] }),
    }
    await scene(spec, async (f, service) => {
      const writeAndCommit = async (first: number, text: string) => {
        await write(f, first, { 'notes.md': text })
        f.work.finish(first, { summary: text })
        await f.work.started(first + 1)
        f.work.finish(first + 1, { commit_message: `docs: ${text}` })
        expect(await f.settled()).toBe('done')
      }
      await writeAndCommit(0, 'first')
      await sync(f, service)
      expect(await f.settled()).toBe('done')
      await service.repeat((await f.runs('code')).at(-1)!.id)
      await writeAndCommit(2, 'second')
      expect(await published(f)).toEqual({
        text: 'second',
        subjects: ['docs: second', 'docs: first'],
      })
    })
  }, 60_000)
})
