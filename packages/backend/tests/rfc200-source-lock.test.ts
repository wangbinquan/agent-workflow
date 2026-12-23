// RFC-200 §8.4 — source-level wiring locks for the nonce/fence chain. The
// behavioral tests exercise the real runner; these assertions keep future
// refactors from bypassing the shared prompt choke point on less common paths
// (fan-in, fan-out aggregation, fusion, workgroups and dynamic workflows).

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { blindClauses, brokenClauses, type SourceLock } from '../../shared/tests/helpers/sourceLock'
import { AGENT_NODE_SOURCE, WRAPPER_MECHANICS_SOURCE } from './helpers/executionMechanismSources'
import { readTaskAgentSources } from './helpers/taskAgentSource'

const ROOT = resolve(import.meta.dir, '..', '..', '..')
const TASK_EXECUTION = 'packages/backend/src/modules/task-execution'
const MEMORY = 'packages/backend/src/modules/memory'

/** One persisted run nonce drives the prompt and every parse of the runner's answer. */
const RUNNER = {
  runner: {
    says: [
      'const envelopeNonce = await opts.persistence.nodeRuns.loadEnvelopeNonce(opts.nodeRunId)',
      'renderEnvelopeFollowupPrompt({\n          envelopeNonce,',
      /renderUserPrompt\(\{[\s\S]*?envelopeNonce,/,
      'detectEnvelopeKind(accumulatedText, envelopeNonce)',
      'extractClarifyEnvelopeBody(accumulatedText, envelopeNonce)',
      'extractLastEnvelope(accumulatedText, envelopeNonce)',
      'parseEnvelope(envelope, opts.agent.outputs, envelopeNonce)',
    ],
  },
  // RFC-407: the aggregator line reads its row through the ledger port. RFC-395 D4: that row is required (its seq
  // anchors the prior-output walk). Both input maps are passed as runNode.inputs and therefore fenced by
  // renderUserPrompt's generic input substitution/auto-append paths.
  wrapper: {
    says: [
      'const aggRun = await ledger.read(aggRunId)',
      "aggRun.envelopeNonce ?? ''",
      'composePriorOutputBlock(',
      'aggInputs[edge.target.portName] = blocks.join',
      'inputs: aggInputs',
      'inputs,',
    ],
  },
  agentNode: { says: ['await ledger.loadEnvelopeNonce(nodeRunId)'] },
} satisfies Record<string, SourceLock>

const FILES = {
  // RFC-460: the one generator lives in platform/contracts; node runs, Intent and Memory all take it there.
  'packages/backend/src/platform/contracts/envelopeNonce.ts': {
    says: ["return randomBytes(8).toString('hex')"],
  },
  [`${TASK_EXECUTION}/application/buildNodeRunMintRecord.ts`]: {
    says: [
      'envelopeNonce: input.envelopeNonce',
      "if (!input.envelopeNonce) throw new Error('node-run-envelope-nonce-required')",
    ],
  },
  // All generic inputs, review values and prior output cross the shared fence choke point.
  'packages/shared/src/prompt.ts': {
    says: [
      'const fence = (name: string, value: string | undefined): string =>',
      'return fence(name, v)',
      '${fence(name, content)}',
      "fence('review-rejection', rc.rejection)",
      "fence('review-comments', rc?.comments)",
      "fence('review-comments', reviewComments.value)",
      "fence('review-sibling-outputs', rc.siblingOutputs)",
      "fence('prior-output', pou.block)",
      'awInputProtocolNote(nonce)',
    ],
  },
  'packages/shared/src/clarify.ts': {
    says: [
      "fenceUntrusted('manual-instruction', b, nonce)",
      'nonce.length > 0 ? sanitizeInlineField(value) : value',
      '`- Q: ${safe(question.title)}`',
      'fenceUntrusted(`prior-output:${portName}`, o.content, nonce)',
    ],
  },
  [`${TASK_EXECUTION}/application/nodeInputs.ts`]: {
    says: ["values.join('\\n\\n---\\n\\n')", 'inputs[name] = values.length === 1'],
  },
  // RFC-317 T39（CC-13）—— 围栏的 nonce 来自**必传的判别式**而不是默认参数：空 nonce 曾经默默走
  // 「不加围栏」的分支，安全路径是你得记得去要的那一条。
  [`${MEMORY}/domain/injectionRendering.ts`]: {
    says: [
      'fenceUntrusted(`memory:${m.id}`, m.bodyMd, fencing.nonce)',
      "fencing.kind === 'legacy-unfenced'",
    ],
  },
  // RFC-217 T3 / RFC-359 W4-D19c：骨架是 nonce 唯一的取用点，直接来自铸行回执；单卡派单 / 批量派单 /
  // 消息回合三处组装都把它传进去。本锁关心的是「nonce 必须先取再渲染」。
  [`${TASK_EXECUTION}/engine/task/workgroup/workgroupTurns.ts`]: {
    says: [
      'renderWgProtocolBlock(',
      'composeMemberPrompt(input.snapshot, memberId, [input.assignment], nonce',
      'composeMemberPrompt(input.snapshot, input.memberId, cards, nonce)',
      'composeMemberPrompt(input.snapshot, input.memberId, null, nonce)',
    ],
    times: { 'spec.prompt(run.envelopeNonce, errorNotice)': 1 },
  },
  [`${TASK_EXECUTION}/engine/task/dynamicWorkflowGenerate.ts`]: {
    says: [
      'const envelopeNonce = await nodeRuns.loadEnvelopeNonce(runId)',
      'buildOrchestratorPrompt({',
      'envelopeNonce,',
    ],
  },
  'packages/backend/src/modules/knowledge-evolution/application/fusionOrchestration.ts': {
    says: ['inputs: { intent: input.intent, memories: serializeMemoriesForPrompt(loaded) }'],
  },
  // RFC-475: the commit agent's prompts live in task-execution domain; the message is the nonce-fenced agent run's
  // port output. RFC-412: the commit&push tail lives in engine/node/commit-push/.
  [`${TASK_EXECUTION}/domain/commitAgent.ts`]: {
    says: ['fenceUntrusted(name, value, envelopeNonce)', "data('commit-diff', opts.diffTruncated)"],
  },
  [`${TASK_EXECUTION}/engine/node/commit-push/runCommitPush.ts`]: {
    says: [
      'promptTemplate: buildPrompt(envelopeNonce)',
      'const msg = result.outputs[ports.commitAgent.messagePort]',
    ],
  },
  // RFC-367: the extraction is its own pure-function file, and its input is runSystemAgent's normalized assistant
  // text. The nonce still has to reach it — a bare-envelope bypass here would let an echoed envelope in the source
  // events be read as the distiller's own answer.
  [`${MEMORY}/application/distill/memoryDistiller.ts`]: {
    says: [
      "fenceUntrusted('memory-distill-source-context'",
      'options.envelopeNonce ?? generateEnvelopeNonce()',
      'parseDistillerCandidates(result.eventText, envelopeNonce)',
    ],
  },
  [`${MEMORY}/application/distill/distillerOutput.ts`]: {
    says: [
      'extractLastEnvelope(eventText, envelopeNonce)',
      "parseEnvelope(envelope, ['candidates'], envelopeNonce)",
    ],
  },
} satisfies Record<string, SourceLock>

/** The preview uses a deterministic non-empty nonce. */
const PREVIEW = { says: ["envelopeNonce: 'PREVIEW'"] } satisfies SourceLock

describe('RFC-200 source wiring locks', () => {
  test('the runner, the wrapper mechanics and the agent node thread the current run nonce', () => {
    expect(brokenClauses(readTaskAgentSources(), RUNNER.runner)).toEqual([])
    expect(brokenClauses(WRAPPER_MECHANICS_SOURCE, RUNNER.wrapper)).toEqual([])
    expect(brokenClauses(AGENT_NODE_SOURCE, RUNNER.agentNode)).toEqual([])
  })

  for (const [path, lock] of Object.entries(FILES)) {
    test(`${path} keeps its part of the chain`, () => {
      expect(brokenClauses(readFileSync(resolve(ROOT, path), 'utf8'), lock)).toEqual([])
    })
  }

  test('the prompt preview of the editor uses a fixed nonce', () => {
    // Read by its literal path: that is how CI knows to run this file when only the frontend changed.
    const preview = resolve(ROOT, 'packages/frontend/src/components/canvas/PromptPreview.tsx')
    expect(brokenClauses(readFileSync(preview, 'utf8'), PREVIEW)).toEqual([])
  })

  test('each clause catches the text that breaks it', () => {
    expect(blindClauses({ ...RUNNER, ...FILES, PREVIEW })).toEqual([])
    expect(
      brokenClauses(
        "const msg = parseEnvelope(envelope, ['candidates'])",
        FILES[`${MEMORY}/application/distill/distillerOutput.ts`]!,
      ),
    ).toEqual([
      'missing: extractLastEnvelope(eventText, envelopeNonce)',
      "missing: parseEnvelope(envelope, ['candidates'], envelopeNonce)",
    ])
  })
})
