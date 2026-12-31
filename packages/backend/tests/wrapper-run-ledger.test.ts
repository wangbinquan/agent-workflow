// RFC-751 — the run of a wrapper says which runs its body has read. Whoever starts it looks there: if one of those has run
// again since, the wrapper first brings back what lies in its folder, and then goes on in a new one. So what the run says may
// change only in the write that starts its work in a new folder. If it changed before that, and the service was killed in
// between, the wrapper would go on in the old folder, which does not hold what is new, and nobody would notice.
//
// A wrapper that starts anew ends what its bodies before have left open. That comes first too: once the new run is there,
// nobody looks at the old bodies again.
import { expect, test } from 'bun:test'

import type { WrapperRunLedgerPorts } from '@/modules/task-execution/application/ports/wrapperRunLedger'
import type { WrapperExecutionRequest } from '@/modules/task-execution/domain/wrapperExecution'
import { createWrapperRunLedger } from '@/modules/task-execution/engine/wrapper/wrapperRunLedger'
import { ConflictError } from '@/platform/errors/domainErrors'

import { graph, runs } from './helpers/wrapperRuns'

const NOTHING_NEW = undefined

/** Opens the git wrapper of `plan → git { … }`, whose newest run is the last one of these, and tells what is written. */
async function open(
  body: readonly string[],
  texts: readonly string[],
  more: { readonly handOver?: boolean; readonly decidedMeanwhile?: string } = {},
) {
  const definition = graph({ git: body }, `plan>${body[0]}`)
  const rows = runs(...texts)
  const run = rows.filter(({ nodeId }) => nodeId === 'git').at(-1)!
  const says: (string | null | undefined)[] = []
  const written: string[] = []
  type Ports = WrapperRunLedgerPorts['persistence']
  const ledger = createWrapperRunLedger({
    taskId: 'task',
    definition,
    containerOf: new Map(body.map((nodeId) => [nodeId, 'git'])),
    execution: undefined,
    consumedInputs: (reads: Readonly<Record<string, string>>) => ({
      consumedUpstreamRunsJson: JSON.stringify(reads),
    }),
    collaboration: {
      callOffGates: async ({
        gateRunIds,
        reason,
      }: Parameters<WrapperRunLedgerPorts['collaboration']['callOffGates']>[0]) => {
        written.push(`calls off ${gateRunIds.join(' ')}: ${reason}`)
      },
    },
    persistence: {
      nodeExecution: { list: async () => rows },
      mergeStates: {
        tryTransition: async ({
          nodeRunId,
          event,
        }: Parameters<Ports['mergeStates']['tryTransition']>[0]) => {
          written.push(`${event.kind} ${nodeRunId}`)
          return true
        },
      },
      wrapperRuns: {
        // The node before the wrapper has run again.
        resolveConsumed: async () => ({ plan: 'r9' }),
        findResumable: async () => ({ id: run.id, status: run.status, previous: run }),
      },
      nodeRuns: {
        set: async ({ to, extra }: Parameters<Ports['nodeRuns']['set']>[0]) => {
          expect(to).toBe('running')
          says.push(extra?.inputs?.consumedUpstreamRunsJson)
          written.push(`starts ${run.id}, ${JSON.stringify(extra?.identity)}`)
        },
        mint: async ({ cause }: Parameters<Ports['nodeRuns']['mint']>[0]) => {
          written.push(`a new run: ${cause}`)
          return 'new'
        },
        transition: async ({
          nodeRunId,
          event,
          extra,
        }: Parameters<Ports['nodeRuns']['transition']>[0]) => {
          if (nodeRunId === more.decidedMeanwhile)
            throw new ConflictError('illegal-node-run-transition', 'it is done')
          const why = extra?.identity?.errorMessage
          written.push(`${event.kind} ${nodeRunId}${why === undefined ? '' : `: ${why}`}`)
        },
      },
    },
  } as unknown as WrapperRunLedgerPorts)

  await ledger.openGeneration('wrapper-git', {
    node: definition.nodes[0],
    containerRunId: null,
    iteration: 0,
    handOver: more.handOver ?? false,
  } as unknown as WrapperExecutionRequest<'wrapper-git'>)
  return { says, written }
}

test.each<[string, string, boolean, string | undefined]>([
  ['it has not begun yet', 'git:pending', false, 'r9'],
  [
    'it has brought back what it had',
    'git:pending merged stands-aside=0 reads=plan:r8',
    false,
    'r9',
  ],
  [
    'its folder is there, and nothing has run again',
    'git:awaiting_human isolating reads=plan:r9',
    false,
    NOTHING_NEW,
  ],
  [
    'its folder is there, and it has to bring that back first',
    'git:awaiting_human isolating reads=plan:r8',
    false,
    NOTHING_NEW,
  ],
  [
    'it is started for nothing but that',
    'git:awaiting_human isolating reads=plan:r8',
    true,
    NOTHING_NEW,
  ],
  [
    'the same, and a person had settled its merge',
    'git:awaiting_human merged reads=plan:r8',
    true,
    NOTHING_NEW,
  ],
])(
  'what a wrapper says that it has read when it is started: %s',
  async (_, text, handOver, plan) => {
    const { says } = await open(['a'], [text], { handOver })
    expect(says).toEqual([plan === undefined ? undefined : JSON.stringify({ plan })])
  },
)

// The page would show the failure of an earlier attempt beside a run that is at work, or has done all it had to.
test('a run that is taken up again forgets how it had ended', async () => {
  const { written } = await open(['a'], ['git:failed isolating handed-over=0 reads=plan:r9'])
  expect(written).toEqual(['starts r0, {"finishedAt":null,"errorMessage":null}'])
})

test('what the bodies before have left is ended before the new run is there, and people are not asked any more first of all', async () => {
  const left = [
    'git:awaiting_review isolating reads=plan:r8',
    'review:awaiting_review@git',
    'gate:awaiting_human@git',
    'a:pending@git',
    'b:done@git conflict-human',
    'git:failed retried',
  ]
  const { written } = await open(['a', 'b', 'review', 'gate'], left)
  expect(written).toEqual([
    'calls off r0 r1 r2: wrapper-started-anew',
    'cancel-by-supersede r0: wrapper-started-anew',
    'cancel-by-supersede r1: wrapper-started-anew',
    'cancel-by-supersede r2: wrapper-started-anew',
    // It had not begun, so there is nothing to explain.
    'cancel-by-supersede r3',
    'abandon r4',
    'a new run: wrapper-init',
    'mark-running new',
  ])
})

test('nobody is troubled when nobody was asked', async () => {
  const { written } = await open(['a'], ['git:failed isolating', 'a:pending@git'])
  expect(written).toEqual(['cancel-by-supersede r1', 'a new run: wrapper-init', 'mark-running new'])
})

// A person decided about the document in the moment before the task's lock was taken: that stays as it is.
test('what has ended by itself meanwhile does not stop the wrapper', async () => {
  const left = ['git:failed isolating', 'review:awaiting_review@git', 'a:pending@git']
  const { written } = await open(['a', 'review'], left, { decidedMeanwhile: 'r1' })
  expect(written.slice(1, 3)).toEqual(['cancel-by-supersede r2', 'a new run: wrapper-init'])
})
