// RFC-730 (RFC-294 W4-E5 step one) — the node intents of a task's frozen workflow snapshot: each node's id, its agent and
// the first line of its prompt. Moved verbatim from workspace-insight's change narrative, which decoded the task DTO's
// workflow snapshot itself; the task's own context now decodes its stored form and hands the narrative the intents
// (`TaskInsightSnapshotQuery`). Pure: anything unreadable yields no intents, never an error.

/** One workflow node's intent: its id, its agent and the first line of its prompt (at most 200 characters). */
export interface TaskInsightNodeIntent {
  readonly nodeId: string
  readonly agentName?: string
  readonly promptHead?: string
}

/** The longest prompt head an intent carries. */
export const NODE_INTENT_PROMPT_HEAD_MAX_CHARS = 200

/** The intents of a workflow snapshot document (already parsed; a JSON text is parsed once more, as before). */
export function taskNodeIntents(workflowSnapshot: unknown): TaskInsightNodeIntent[] {
  try {
    const snap = (
      typeof workflowSnapshot === 'string' ? JSON.parse(workflowSnapshot) : workflowSnapshot
    ) as {
      nodes?: Array<{ id?: string; agentName?: string; prompt?: string; title?: string }>
    }
    return (snap?.nodes ?? []).flatMap((n) => {
      if (typeof n.id !== 'string') return []
      const head = typeof n.prompt === 'string' ? (n.prompt.split('\n')[0] ?? '') : undefined
      return [
        {
          nodeId: n.id,
          ...(typeof n.agentName === 'string' ? { agentName: n.agentName } : {}),
          ...(head !== undefined && head !== ''
            ? { promptHead: head.slice(0, NODE_INTENT_PROMPT_HEAD_MAX_CHARS) }
            : {}),
        },
      ]
    })
  } catch {
    return []
  }
}
