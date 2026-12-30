// RFC-370 §10 V20 —— fusion 引擎任务的工作区载荷：种子树（技能某一版本的精确字节，可叠一层上轮提案作未提交改动）与
// 收集回来的提案里 agent 的结果清单。
// RFC-560 (RFC-294 S9 step 15): moved here from `public/types.ts` — once the fusion engine task port left the public
// surface, no other context read these shapes; they are Knowledge Evolution's own value types.

import { admitSkillFileNames } from '@agent-workflow/shared'

import { ValidationError } from '@/platform/errors/domainErrors'

/** One file of a skill tree (SKILL.md included), as exact bytes. */
export interface FusionTreeFile {
  readonly path: string
  readonly content: Uint8Array
}

/** The agent's result manifest as the workspace held it. */
export type FusionResultManifestRead =
  | { readonly kind: 'missing' }
  | { readonly kind: 'not-a-file' }
  | { readonly kind: 'file'; readonly text: string }

/**
 * The tree the agent left, every file under the name the skill will store it by. A name the starting version already had
 * (`base`) stays as it is, also where an older release let in two that do not go together; what the agent added has to
 * keep the rule for skill files, beside everything it left.
 */
export function proposedSkillTree(
  collected: readonly FusionTreeFile[],
  base: readonly string[],
): readonly FusionTreeFile[] {
  const stored = new Set(base)
  const kept = collected.filter(({ path }) => stored.has(path))
  const added = collected.filter(({ path }) => !stored.has(path))
  const admitted = admitSkillFileNames(
    kept.map(({ path }) => path),
    added.map(({ path }) => path),
  )
  if (!admitted.ok) throw new ValidationError('fusion-proposal-invalid', admitted.problem.message)
  return [
    ...kept,
    ...added.map(({ content }, index) => ({ path: admitted.paths[index]!, content })),
  ]
}
