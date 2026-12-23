// RFC-735 — the prompt a node run was given, read the way the daemon reads it: the prompt operations over the local
// files of a runs directory (a short prompt sits in the row, a long one in its file).
import type { NodeRunPromptRow } from '@/modules/task-execution/application/ports/nodeRunPromptContent'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import { Paths } from '@/platform/configuration/installationPaths'

export function readNodeRunPrompt(
  row: NodeRunPromptRow | null | undefined,
  runsDir: string = Paths.runsDir,
): Promise<string | null> {
  return composeNodeRunPromptOperations(createFileNodeRunPromptContent(runsDir)).read(row)
}
