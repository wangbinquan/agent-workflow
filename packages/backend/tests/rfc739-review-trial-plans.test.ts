// RFC-739 (design §2.1): three pieces of the review runs that used to be put together in the application graph — the plan
// of one trial, where a comment came from, and whether a comparison's reviewer is an account in use.
import { describe, expect, test } from 'bun:test'
import type { ReviewTaskOption } from '@agent-workflow/shared'
import type { ReviewRunDependencies } from '@/modules/task-execution/application/ports/reviewRuns'
import type { EvaluationDependencies } from '@/modules/task-execution/application/ports/workflowEvaluations'
import { createReviewRuns } from '@/modules/task-execution/application/reviewRuns'
import { createWorkflowEvaluations } from '@/modules/task-execution/application/workflowEvaluations'
import { wsRef } from './helpers/workspaceRefs'
import { author, budget, method } from './helpers/reviewExperiment'
import { spec } from './helpers/workflowEvaluation'

/** Review runs over one readable task with one changed file; `asked` lists the lookups in order. */
function runsWith(change: Partial<ReviewRunDependencies> = {}) {
  const asked: string[] = []
  const unused = async (): Promise<never> => {
    throw new Error('no run may start here')
  }
  const { facts, ...others } = change
  const runs = createReviewRuns({
    facts: {
      production: async () => true,
      choices: async () => [],
      existing: async () => null,
      reviewCase: async () => null,
      source: async (taskId, repoId) => {
        asked.push('target')
        return {
          taskId,
          repoId,
          name: taskId,
          input: {},
          baseline: 'base',
          ancestry: [taskId],
          sourceRef: null,
          root: taskId,
          workspace: wsRef('/work/' + taskId),
          mount: '',
        }
      },
      ...facts,
    },
    caseRepository: async () => null,
    visible: async () => true,
    read: async () => ({ oversized: false, content: 'send(event)', size: 11 }),
    diff: async () => 'patch',
    available: async () => [],
    method: async () => {
      asked.push('method')
      return method()
    },
    launch: unused,
    cancel: unused,
    usage: unused,
    ...others,
  })
  return { runs, asked }
}

describe('the plan of one trial', () => {
  const request = {
    target: { taskId: 'task-1', repoId: 'repo', paths: ['a.ts'] },
    revision: 2,
    budget,
  }
  const chosen = method().method
  const ref = { id: chosen.id, revision: chosen.revision, digest: chosen.digest }

  test('a task of its own runs the example over the target as it is now, under the given budget', async () => {
    const { runs, asked } = runsWith()
    const plan = await runs.planTrial(author, request, ref, 'the example', 'check-1~trial-1')
    expect(plan).toMatchObject({
      purpose: 'check-trial',
      sampleId: 'check-1~trial-1',
      budget,
      target: { taskId: 'task-1', paths: ['a.ts'] },
      method: { id: chosen.id, digest: chosen.digest },
    })
    expect(plan.taskId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(JSON.stringify(plan)).toContain('the example')
    // The target is read before the method.
    expect(asked.indexOf('method')).toBeGreaterThan(asked.lastIndexOf('target'))
    const again = await runs.planTrial(author, request, ref, 'the example', 'check-1~trial-1')
    expect(again.taskId).not.toBe(plan.taskId)
  })
})

describe('where a comment came from', () => {
  const CASE = { name: 'Review of the design', startedAt: 7, caseId: 'case-1' }

  test('the case whose document the task reviewed, when it is about this repository', async () => {
    const { runs } = runsWith({
      facts: { reviewCase: async () => CASE } as never,
      caseRepository: async (caseId) => (caseId === 'case-1' ? 'repo' : null),
    })
    expect(await runs.commentOrigin(author, 'task-1', 'repo')).toEqual({
      id: 'task-1',
      name: 'Review of the design',
      startedAt: 7,
      sourceCaseId: 'case-1',
      repos: [{ id: 'repo', name: 'repo' }],
    } as unknown as ReviewTaskOption)
    expect(await runs.commentOrigin(author, 'task-1', 'another')).toBeUndefined()
    // Looking for the comments of a task, no repository has to be named.
    const found = async (repoId?: string) =>
      (await runs.choices(author, { source: 'comment', taskId: 'task-1', repoId })).map(
        (option) => option.sourceCaseId,
      )
    expect(await found()).toEqual(['case-1'])
    expect(await found('repo')).toEqual(['case-1'])
    expect(await found('another')).toEqual([])
  })

  test('an ordinary task is not a case, and one the person cannot see says nothing', async () => {
    const ordinary = { id: 'task-1', name: 't', startedAt: 1, repos: [] }
    const listed = runsWith({ facts: { choices: async () => [ordinary] } as never })
    expect(await listed.runs.commentOrigin(author, 'task-1', 'repo')).toBeUndefined()
    const hidden = runsWith({
      facts: { reviewCase: async () => CASE } as never,
      caseRepository: async () => 'repo',
      visible: async () => false,
    })
    expect(await hidden.runs.commentOrigin(author, 'task-1', 'repo')).toBeUndefined()
  })
})

describe("a comparison's reviewer", () => {
  const evaluationsFor = (active: readonly string[]) => {
    const asked: (readonly string[])[] = []
    const evaluations = createWorkflowEvaluations({
      store: { series: async () => [] },
      runs: runsWith().runs,
      price: async (runtime: string, model: string) => ({
        runtime,
        model,
        priceId: 'price-1',
        maxRate: 1e-6,
      }),
      check: async () => {
        throw new Error('no check is asked for')
      },
      accounts: {
        activeUserIds: async (ids: readonly string[]) => {
          asked.push(ids)
          return ids.filter((id) => active.includes(id))
        },
      },
    } as unknown as EvaluationDependencies)
    return { evaluations, asked }
  }
  const blockers = async (reviewerId: string, active: readonly string[]) => {
    const { evaluations, asked } = evaluationsFor(active)
    const preview = await evaluations.preview(author, { ...spec(1), reviewerId })
    return { codes: preview.blockers.map((each) => each.code), asked }
  }

  test('somebody else whose account is in use', async () => {
    const { codes, asked } = await blockers('reviewer', ['reviewer'])
    expect(codes).not.toContain('independent-reviewer')
    expect(asked).toEqual([['reviewer']])
  })

  test('not the author, and nobody whose account is no longer in use', async () => {
    expect((await blockers('author', ['author', 'reviewer'])).codes).toContain(
      'independent-reviewer',
    )
    expect((await blockers('reviewer', ['author'])).codes).toContain('independent-reviewer')
  })
})
