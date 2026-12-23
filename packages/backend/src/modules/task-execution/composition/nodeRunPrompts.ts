import type {
  NodeRunPromptContentEffects,
  NodeRunPromptOperations,
  NodeRunPromptRow,
} from '../application/ports/nodeRunPromptContent'
import {
  readNodeRunPromptContent,
  requireNodeRunPromptContentEffects,
  storeNodeRunPromptContent,
} from '../application/nodeRunPrompt'
import { createFileNodeRunPromptContent } from '../infrastructure/local/fileNodeRunPromptContent'

/** RFC-526: the standalone selection's prompt content — local prompt files under a runs directory. */
export { createFileNodeRunPromptContent }

/** RFC-526: the caller's prompt content (standalone: `createFileNodeRunPromptContent(<appHome>/runs)`). */
export function composeNodeRunPromptOperations(
  content: NodeRunPromptContentEffects,
): NodeRunPromptOperations {
  requireNodeRunPromptContentEffects(content)
  return Object.freeze({
    async store(taskId: string, nodeRunId: string, prompt: string) {
      return await storeNodeRunPromptContent(content, taskId, nodeRunId, prompt)
    },
    async read(row: NodeRunPromptRow | null | undefined) {
      return await readNodeRunPromptContent(content, row)
    },
  })
}
