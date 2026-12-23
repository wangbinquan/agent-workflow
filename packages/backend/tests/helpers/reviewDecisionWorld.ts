// RFC-294 AC-16 — one open review round behind a real HTTP application, with everything a decision announces recorded.
//
// The entry is the public one (`POST /api/reviews/:nodeRunId/decision`), so the tests judge what a caller receives. The
// after-commit pump, the WebSocket topic and the fact-change signals are the production ones; the durable dispatcher does
// not run unless a case drains it.
import { join } from 'node:path'
import { attachCollaborationFactChanges } from '@/modules/collaboration/composition/processFacts'
import { attachTaskFactChanges } from '@/modules/task-execution/composition/processFacts'
import { installCommittedEventProjectionHarness } from './committedEventHarness'
import type { ProviderApplicationBinding, ProviderDatabaseHarness } from './eachProvider'
import { createProviderHttpApplicationFromBinding } from './providerHttpApplication'
import { captureTaskFrames } from './realtimeTopics'
import { patchTaskFixture, readTaskFixtures } from './model'
import { seedReviewRound } from './reviewDecisionFixture'

const HEADERS = { Authorization: 'Bearer tok', 'content-type': 'application/json' }

export interface ReviewReply {
  readonly status: number
  readonly body: Record<string, unknown> & { readonly receipt?: Record<string, unknown> }
}

export async function openReviewDecisionWorld(
  harness: ProviderDatabaseHarness,
  options: {
    /** The database the application runs on, when it is not the harness's own handle. */
    readonly binding?: ProviderApplicationBinding
    /** RFC-396: the review node returns its decision instead of driving its upstream. */
    readonly returnDecision?: boolean
  } = {},
) {
  const binding = options.binding ?? harness.applicationBinding
  const round = await seedReviewRound(harness.db)
  if (options.returnDecision === true) {
    const [task] = await readTaskFixtures(harness.db, { id: round.taskId })
    const definition = JSON.parse(task!.workflowSnapshot) as { nodes: Record<string, unknown>[] }
    for (const node of definition.nodes)
      if (node['kind'] === 'review') node['decisionHandling'] = 'return-decision'
    await patchTaskFixture(
      harness.db,
      { id: round.taskId },
      { workflowSnapshot: JSON.stringify(definition) },
    )
  }
  const application = await createProviderHttpApplicationFromBinding(binding, {
    token: 'tok',
    opencodeVersion: '1.14.99',
    dbVersion: 1,
    appHome: round.appHome,
    configPath: join(round.appHome, 'config.json'),
  })
  const signals: unknown[] = []
  const detachCollaboration = attachCollaborationFactChanges(binding.db, {
    changed: (change) => signals.push({ from: 'collaboration', ...change }),
  })
  const detachTask = attachTaskFactChanges(binding.db, {
    changed: (change) => signals.push({ from: 'task', ...change }),
  })
  const releasePump = await installCommittedEventProjectionHarness(
    binding.db,
    application.realtimeTopics.task,
  )
  const frames = captureTaskFrames(application.realtimeTopics.task, round.taskId)
  const request = async (path: string, init: RequestInit = {}): Promise<ReviewReply> => {
    const response = await application.app.request(path, {
      ...init,
      headers: { ...HEADERS, ...(init.headers as Record<string, string> | undefined) },
    })
    return { status: response.status, body: (await response.json()) as ReviewReply['body'] }
  }
  return {
    round,
    application,
    /** WebSocket frames of the task, in delivery order. */
    frames: frames.messages,
    /** Fact-change signals queued by the transaction and delivered after its commit. */
    signals,
    decide: (body: Record<string, unknown>, key: string) =>
      request(`/api/reviews/${round.reviewRunId}/decision`, {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: JSON.stringify({ reviewIteration: 0, ...body }),
      }),
    cancel: () => request(`/api/tasks/${round.taskId}/cancel`, { method: 'POST' }),
    /** What a user reads afterwards: the review list, the badge count, the round and its versions, the task. */
    async lists() {
      const paths = [
        '/api/reviews?status=all',
        '/api/reviews/pending-count',
        `/api/reviews/${round.reviewRunId}`,
        `/api/reviews/${round.reviewRunId}/versions`,
        `/api/reviews/${round.reviewRunId}/rounds`,
        `/api/tasks/${round.taskId}`,
        `/api/tasks/${round.taskId}/node-runs`,
      ]
      return Object.fromEntries(
        await Promise.all(
          paths.map(async (path) => [
            path.replace(round.reviewRunId, ':run').replace(round.taskId, ':task'),
            await request(path),
          ]),
        ),
      ) as Record<string, ReviewReply>
    },
    async close() {
      frames.stop()
      releasePump()
      detachTask()
      detachCollaboration()
      await application.dispose()
      round.cleanup()
    },
  }
}
export type ReviewDecisionWorld = Awaited<ReturnType<typeof openReviewDecisionWorld>>
