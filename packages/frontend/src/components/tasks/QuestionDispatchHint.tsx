// What sending a question does to the wrappers of the workflow, in sentences, for as long as it is not sent: the finished
// ones around the node that is to hear it go on, and open ones behind that node step aside first. The answer pages say it
// under the picker, and a card of the board on the row of each node that has the question.
import type { TaskQuestionDispatchEffects } from '@agent-workflow/shared'
import { useTranslation } from 'react-i18next'
import { FeedbackStack } from '@/components/FeedbackStack'
import { nodeNameInASentence } from '@/lib/node-names'

/** The sentence on a wrapper that goes on, but not before another node has run, by the reason. */
const GOES_ON_AFTER = {
  'waits-for-node': 'taskQuestions.goesOnAfterNodeHint',
  'waits-for-question': 'taskQuestions.goesOnAfterQuestionHint',
} as const

/** The sentence on a wrapper that starts over because of a node before it, by the reason. */
const BECAUSE_OF_A_NODE = {
  'waits-for-node': 'taskQuestions.goesOnWaitsForNodeHint',
  'waits-for-question': 'taskQuestions.goesOnWaitsForQuestionHint',
  'node-ran-again': 'taskQuestions.goesOnNodeRanAgainHint',
} as const

export function QuestionDispatchHint({
  effects,
  workflowSnapshot,
  testid,
}: {
  /** The board's entry of the node that is to hear the question. An older daemon does not send the two fields. */
  effects: Partial<TaskQuestionDispatchEffects>
  workflowSnapshot: unknown
  testid: string
}) {
  const { t } = useTranslation()
  const nameOf = (nodeId: string) => nodeNameInASentence(workflowSnapshot, nodeId, t)
  // Two wrappers without a title have one name, and may get the same sentence: by it, how many wrappers it is about.
  const sentences = new Map<string, number>()
  const say = (wrapperNodeId: string, sentence: (name: string) => string) => {
    const name = nameOf(wrapperNodeId)
    if (name === null) return
    const said = sentence(name)
    sentences.set(said, (sentences.get(said) ?? 0) + 1)
  }

  const { goesOn = null, stepsAside = [] } = effects
  if (goesOn !== null) {
    const { wrapperNodeId, startsOver, waitsFor, loops, startsOverWithOthers } = goesOn
    if (startsOver?.wrapperNodeId !== wrapperNodeId)
      say(wrapperNodeId, (name) => t('taskQuestions.goesOnHint', { name }))
    if (waitsFor !== null) {
      const { nodeId, reason } = waitsFor
      const node = nameOf(nodeId) ?? nodeId
      say(waitsFor.wrapperNodeId, (name) => t(GOES_ON_AFTER[reason], { name, node }))
    }
    if (startsOver?.reason === 'structure-changed')
      say(startsOver.wrapperNodeId, (name) => t('taskQuestions.goesOnChangedHint', { name }))
    else if (startsOver !== null) {
      const { nodeId, reason } = startsOver
      const node = nameOf(nodeId) ?? nodeId
      say(startsOver.wrapperNodeId, (name) => t(BECAUSE_OF_A_NODE[reason], { name, node }))
    }
    for (const { wrapperNodeId: loop, moreRounds: count } of loops)
      say(loop, (name) => t('taskQuestions.goesOnLoopHint', { name, count }))
    if (startsOverWithOthers !== null)
      say(startsOverWithOthers, (name) => t('taskQuestions.goesOnStartsOverHint', { name }))
  }
  for (const wrapperNodeId of stepsAside)
    say(wrapperNodeId, (name) => t('taskQuestions.stepsAsideHint', { name }))

  return (
    <FeedbackStack className="question-dispatch-hint" testid={testid}>
      {[...sentences].map(([sentence, wrappers]) => (
        <div key={sentence} className="form-field__hint">
          {wrappers === 1 ? sentence : t('taskQuestions.sameForWrappers', { sentence, wrappers })}
        </div>
      ))}
    </FeedbackStack>
  )
}
