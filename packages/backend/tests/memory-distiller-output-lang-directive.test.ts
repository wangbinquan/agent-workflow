import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { memoryRealtimeOf } from './helpers/realtimeTopics'
import { createNodeRunQueries, createNodeOutputQueries } from '@/modules/task-execution/composition'
import { runDistill, type RunDistillOptions } from './helpers/memoryDistill'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import { createFileReviewArtifactContent } from '@/modules/collaboration/infrastructure/local/fileReviewArtifactContent'
// RFC-050 — locks the output-language directive plumbing in the distiller.
//
// Verifies:
//   D1: outputLang='en-US' (and undefined fallback) appends the English
//       directive at the END of the user prompt.
//   D2: outputLang='zh-CN' appends the Chinese directive at the END.
//   D3: runDistill reads outputLang FROM THE JOB ROW (not config) so
//       retries / merged-sibling reruns stay consistent even if the
//       admin flips config.memoryDistillLang mid-batch.
//   D4: DISTILLER_SYSTEM_PROMPT body is unchanged vs RFC-041 baseline:
//       no occurrences of either directive's distinguishing characters
//       have leaked into the system prompt. (The full SHA-256 hash lock
//       lives in memory-distiller-grep-output-lang-directive.test.ts so
//       that test file owns the dedicated source-layer guard surface.)

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildDistillerUserPrompt } from '../src/modules/memory/application/distill/memoryDistiller'
import {
  DISTILLER_OUTPUT_LANG_DIRECTIVE,
  DISTILLER_SYSTEM_PROMPT,
} from '../src/modules/memory/domain/distillPrompt'
import { emptySystemAgentOutputEvidence } from '@/modules/task-execution/application/systemAgentRun'
import type { SystemAgentRunOptions } from '@/modules/task-execution/infrastructure/local/nativeSystemAgentRun'
import { describeEachProvider } from './helpers/eachProvider'
import { DatabaseCommittedReviewArtifactReader } from '../src/modules/collaboration/infrastructure/committedReviewArtifactReader'
import { DrizzleMemoryDistillWorkStore } from '../src/modules/memory/infrastructure/memoryDistillWorkStore'
import {
  createClarifyAnswerQueries,
  createReviewFeedbackSourceQueries,
} from '@/modules/collaboration/composition'
import { taskKnowledgeQueriesFor } from './helpers/taskKnowledge'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

// RFC-366 起 LoadedSourceEvents 有五路源；本文件只断言语言指令，五路全空。
const EMPTY_EVENTS = { clarify: [], review: [], feedback: [], agentRun: [], taskRun: [] }

/** RFC-367: the distiller now runs through `runSystemAgent`, so the fake returns
 *  a run RESULT (normalized assistant text) instead of raw stdout. The nonce is
 *  read back out of the prompt because that is where the protocol block puts
 *  it — the same place the real agent reads it from. */
function emptyDistillerEventText(opts: SystemAgentRunOptions): string {
  const nonce = /nonce="([^"]+)"/.exec(opts.prompt)?.[1] ?? ''
  return `<workflow-output nonce="${nonce}"><port name="candidates">{"candidates":[]}</port></workflow-output>`
}

describe('RFC-050 buildDistillerUserPrompt — output language directive', () => {
  test('D1: outputLang en-US (default) appends English directive at the end', () => {
    const promptDefault = buildDistillerUserPrompt({
      events: EMPTY_EVENTS,
      scopeContexts: [],
      taskId: null,
    })
    const promptExplicit = buildDistillerUserPrompt({
      events: EMPTY_EVENTS,
      scopeContexts: [],
      taskId: null,
      outputLang: 'en-US',
    })
    // Both must equal each other byte-for-byte: omitted outputLang === 'en-US'.
    expect(promptDefault).toBe(promptExplicit)
    expect(promptDefault.endsWith(DISTILLER_OUTPUT_LANG_DIRECTIVE['en-US'])).toBe(true)
    // The directive must come AFTER the existing "# Instructions" block.
    const instrIdx = promptDefault.indexOf('# Instructions')
    const dirIdx = promptDefault.lastIndexOf(DISTILLER_OUTPUT_LANG_DIRECTIVE['en-US'])
    expect(instrIdx).toBeGreaterThan(-1)
    expect(dirIdx).toBeGreaterThan(instrIdx)
    // English directive must NOT contain CJK characters.
    expect(/\p{Script=Han}/u.test(DISTILLER_OUTPUT_LANG_DIRECTIVE['en-US'])).toBe(false)
  })

  test('D2: outputLang zh-CN appends the Chinese directive at the end', () => {
    const prompt = buildDistillerUserPrompt({
      events: EMPTY_EVENTS,
      scopeContexts: [],
      taskId: null,
      outputLang: 'zh-CN',
    })
    expect(prompt.endsWith(DISTILLER_OUTPUT_LANG_DIRECTIVE['zh-CN'])).toBe(true)
    expect(prompt.endsWith(DISTILLER_OUTPUT_LANG_DIRECTIVE['en-US'])).toBe(false)
    // Chinese directive must contain CJK characters AND keep the literal
    // `[category:xxx]` lowercase-ASCII prefix marker so the category
    // protocol survives translation.
    expect(/\p{Script=Han}/u.test(DISTILLER_OUTPUT_LANG_DIRECTIVE['zh-CN'])).toBe(true)
    expect(DISTILLER_OUTPUT_LANG_DIRECTIVE['zh-CN']).toContain('[category:xxx]')
  })

  describeEachProvider('persisted job language', (harness) => {
    let root: string
    let previousHome: string | undefined
    beforeEach(() => {
      previousHome = process.env.AGENT_WORKFLOW_HOME
      root = mkdtempSync(join(tmpdir(), 'memory-language-provider-'))
      scopedEnv.set('AGENT_WORKFLOW_HOME', root)
    })
    afterEach(() => {
      if (previousHome === undefined) scopedEnv.unset('AGENT_WORKFLOW_HOME')
      else scopedEnv.set('AGENT_WORKFLOW_HOME', previousHome)
      rmSync(root, { recursive: true, force: true })
    })
    test('D3: runDistill reads outputLang from the job row (mid-batch config flip is ignored)', async () => {
      const captured: SystemAgentRunOptions[] = []
      const runFn: RunDistillOptions['runFn'] = async (opts) => {
        captured.push(opts)
        return {
          status: 'ok',
          exitCode: 0,
          eventText: emptyDistillerEventText(opts),
          stderrTail: '',
          durationMs: 1,
          scratchDir: `${opts.scratchParent}/${opts.scratchName ?? 'unnamed'}`,
          scratchRetained: true,
          outputEvidence: emptySystemAgentOutputEvidence(),
          capturedSessionId: 'ses_lang_probe',
        }
      }
      const db = harness.db
      const memory = {
        store: new DrizzleMemoryDistillWorkStore(
          db,
          createClarifyAnswerQueries(db, taskExecutionParticipants),
          createReviewFeedbackSourceQueries(db),
          createNodeRunQueries(db),
          createNodeOutputQueries(db),
          taskKnowledgeQueriesFor(db),
          memoryRealtimeOf(),
        ),
        nodeRunPrompts: composeNodeRunPromptOperations(
          createFileNodeRunPromptContent(join(root, 'runs')),
        ),
        reviewedArtifacts: new DatabaseCommittedReviewArtifactReader(
          db,
          createFileReviewArtifactContent(root),
        ),
      }
      await runDistill({
        store: memory.store,
        nodeRunPrompts: memory.nodeRunPrompts,
        reviewedArtifacts: memory.reviewedArtifacts,
        runFn,
        job: {
          id: 'job-zh',
          debounceKey: 'k',
          sourceKind: 'feedback',
          sourceEventId: 'evt',
          taskId: null,
          scopeResolved: {
            agentIds: [],
            workflowId: null,
            repoId: null,
            includeGlobal: true,
          },
          status: 'running',
          attempts: 0,
          nextRunAt: 0,
          lastError: null,
          createdAt: 0,
          startedAt: null,
          finishedAt: null,
          outputLang: 'zh-CN',
        },
        siblings: [],
      })
      await runDistill({
        store: memory.store,
        nodeRunPrompts: memory.nodeRunPrompts,
        reviewedArtifacts: memory.reviewedArtifacts,
        runFn,
        job: {
          id: 'job-null',
          debounceKey: 'k2',
          sourceKind: 'feedback',
          sourceEventId: 'evt2',
          taskId: null,
          scopeResolved: {
            agentIds: [],
            workflowId: null,
            repoId: null,
            includeGlobal: true,
          },
          status: 'running',
          attempts: 0,
          nextRunAt: 0,
          lastError: null,
          createdAt: 0,
          startedAt: null,
          finishedAt: null,
          outputLang: null,
        },
        siblings: [],
      })
      expect(captured).toHaveLength(2)
      expect(captured[0]!.prompt.endsWith(DISTILLER_OUTPUT_LANG_DIRECTIVE['zh-CN'])).toBe(true)
      // null on the row → 'en-US' runtime fallback (RFC-041 baseline preserved).
      expect(captured[1]!.prompt.endsWith(DISTILLER_OUTPUT_LANG_DIRECTIVE['en-US'])).toBe(true)
    })
  })

  test('D4: DISTILLER_SYSTEM_PROMPT body has no CJK characters (still English-only)', () => {
    // Spot-check the cheapest invariant; the SHA-256 hash baseline lives in
    // memory-distiller-grep-output-lang-directive.test.ts (T4 grep guard).
    expect(/\p{Script=Han}/u.test(DISTILLER_SYSTEM_PROMPT)).toBe(false)
    expect(DISTILLER_SYSTEM_PROMPT).toContain('written in plain English')
  })
})
