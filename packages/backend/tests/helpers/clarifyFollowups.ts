// A follow-up generates in the background: `start` answers once the request passed its checks, and whoever waits for the
// questions watches the round, as the page does.
import type { ClarifyFollowup } from '@agent-workflow/shared'
import type { ClarifyFollowupOperations } from '@/modules/collaboration/application/ports/clarifyFollowup'

/**
 * Starts a follow-up (or joins the same one while it runs) and waits until it has settled. A failed one rejects with the
 * failure the round shows; for one that landed, the same request sent again answers with the questions it made.
 */
export async function appendFollowup(
  operations: Pick<ClarifyFollowupOperations, 'start' | 'status'>,
  nodeRunId: string,
  request: ClarifyFollowup,
  editor: Parameters<ClarifyFollowupOperations['start']>[2],
): Promise<{ questionIds: string[] }> {
  for (;;) {
    const started = await operations.start(nodeRunId, request, editor)
    if (started.state === 'done') return { questionIds: started.questionIds }
    while (operations.status(nodeRunId)?.state === 'running') await Bun.sleep(1)
    const failure = operations.status(nodeRunId)
    if (failure?.requestId === request.requestId)
      throw Object.assign(new Error(failure.error?.message), { code: failure.error?.code })
    // Canceled, but the model run has not ended yet: the round is still occupied.
    await Bun.sleep(1)
  }
}
