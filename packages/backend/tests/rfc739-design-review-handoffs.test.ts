// RFC-739 (design §2.1): what reviews ask about designs, moved out of the application graph into
// `application/graph-development/reviewHandoffs.ts`. A check is offered the designs of cases the person may work on, and a
// reconsideration is closed only by the watch it was handed to. The two functions look things up in different orders, and
// the difference shows: a refused case is silently not offered, while a refused watch is refused out loud.
import { describe, expect, test } from 'bun:test'
import { createDesignReviewHandoffs } from '@/modules/development-automation/application/graph-development/reviewHandoffs'
import { NotFoundError } from '@/platform/errors/domainErrors'
import { buildActor } from './helpers/auth/actor'

type Dependencies = Parameters<typeof createDesignReviewHandoffs>[0]

const MARKER = '[review-check/check-1/2/handoff-1]'
const REF = { designId: 'design-1', revision: 5, watchId: 'watch-1' }
const DOCUMENT = {
  id: 'design-1',
  repositoryId: 'repo-1',
  caseId: 'case-1',
  revision: 5,
  decisionWatches: [
    {
      id: 'watch-1',
      requirementId: 'requirement-1',
      anchor: 'decision-anchor',
      alternatives: `Look again when it fails ${MARKER}`,
      source: { revision: 3 },
    },
  ],
}

const person = (permissions: readonly string[]) => ({
  ...buildActor({
    source: 'session',
    user: { id: 'ann', username: 'ann', displayName: 'Ann', role: 'user', status: 'active' },
  }),
  permissions: new Set(permissions),
})
const EDITOR = person(['digital-employees:read', 'development-missions:interact']) as never
const READER = person(['digital-employees:read']) as never
const OUTSIDER = person(['development-missions:interact']) as never

/** The handoffs over one design, and everything they asked, in order. */
function handoffs(
  change: {
    readonly design?: object | null
    readonly document?: object
    readonly refused?: readonly string[]
    readonly cases?: readonly string[]
  } = {},
) {
  const asked: unknown[][] = []
  const design = change.design === undefined ? { id: 'design-1', caseId: 'case-1' } : change.design
  const deps = {
    queries: {
      identity: async (id: string) => {
        asked.push(['identity', id])
        return design
      },
      byCase: async (caseId: string) => {
        asked.push(['byCase', caseId])
        return design
      },
      repositoryDesigns: async (
        repoId: string,
        term: string,
        visible: (caseId: string) => Promise<boolean>,
      ) => {
        asked.push(['repositoryDesigns', repoId, term])
        const shown = []
        for (const caseId of change.cases ?? ['case-1'])
          if (await visible(caseId))
            shown.push({ id: `design-of-${caseId}`, title: caseId, revision: 1 })
        return shown
      },
    },
    commands: {
      document: async (id: string, revision?: number) => {
        asked.push(['document', id, revision])
        return change.document ?? DOCUMENT
      },
    },
    caseAccess: {
      authorize: async (_actor: unknown, caseId: string, edit: boolean) => {
        asked.push(['authorize', caseId, edit])
        if (change.refused?.includes(caseId)) throw new NotFoundError('case-not-found', caseId)
      },
    },
  } as unknown as Dependencies
  return { ...createDesignReviewHandoffs(deps), asked }
}

describe('the repository a case is about', () => {
  test('it is the one its design document names; a case without a design has none', async () => {
    const found = handoffs()
    expect(await found.caseRepository('case-1')).toBe('repo-1')
    expect(found.asked).toEqual([
      ['byCase', 'case-1'],
      ['document', 'design-1', undefined],
    ])
    expect(await handoffs({ design: null }).caseRepository('case-1')).toBeNull()
  })
})

describe('the designs a check can be linked to', () => {
  test('both rights are needed, and without them no design is looked at', async () => {
    for (const actor of [READER, OUTSIDER]) {
      const { designTargets, asked } = handoffs()
      expect(await designTargets(actor, 'repo-1', 'term')).toEqual([])
      expect(asked).toEqual([])
    }
  })

  test('designs of cases the person may not work on are left out, and nothing is said about them', async () => {
    const { designTargets, asked } = handoffs({
      cases: ['case-1', 'case-2', 'case-3'],
      refused: ['case-2'],
    })
    expect(await designTargets(EDITOR, 'repo-1', 'term')).toEqual([
      { id: 'design-of-case-1', title: 'case-1', revision: 1 },
      { id: 'design-of-case-3', title: 'case-3', revision: 1 },
    ])
    expect(asked).toEqual([
      ['repositoryDesigns', 'repo-1', 'term'],
      ['authorize', 'case-1', true],
      ['authorize', 'case-2', true],
      ['authorize', 'case-3', true],
    ])
  })
})

describe('the watch a reconsideration was handed to', () => {
  test('the saved watch that names the handoff, at the revision asked for', async () => {
    const { watchDestination, asked } = handoffs()
    expect(await watchDestination(READER, 'repo-1', REF, MARKER)).toEqual({
      ...REF,
      caseId: 'case-1',
      requirementId: 'requirement-1',
      sourceRevision: 3,
      anchor: 'decision-anchor',
    })
    expect(asked).toEqual([
      ['identity', 'design-1'],
      ['authorize', 'case-1', false],
      ['document', 'design-1', 5],
    ])
  })

  test('no such design, or nobody who may read designs: none, before any case is asked about', async () => {
    const missing = handoffs({ design: null })
    expect(await missing.watchDestination(READER, 'repo-1', REF, MARKER)).toBeNull()
    expect(missing.asked).toEqual([['identity', 'design-1']])
    const outsider = handoffs()
    expect(await outsider.watchDestination(OUTSIDER, 'repo-1', REF, MARKER)).toBeNull()
    expect(outsider.asked).toEqual([['identity', 'design-1']])
  })

  test("a case the person may not see is refused with its owner's own answer", async () => {
    const { watchDestination, asked } = handoffs({ refused: ['case-1'] })
    await expect(watchDestination(READER, 'repo-1', REF, MARKER)).rejects.toMatchObject({
      code: 'case-not-found',
    })
    expect(asked).toEqual([
      ['identity', 'design-1'],
      ['authorize', 'case-1', false],
    ])
  })

  test('another watch, another handoff, another repository, or a design without watches: none', async () => {
    const { watchDestination } = handoffs()
    expect(await watchDestination(READER, 'repo-1', { ...REF, watchId: 'w-2' }, MARKER)).toBeNull()
    expect(await watchDestination(READER, 'repo-1', REF, '[review-check/check-1/2/h-2]')).toBeNull()
    expect(await watchDestination(READER, 'repo-2', REF, MARKER)).toBeNull()
    const { decisionWatches: _none, ...withoutWatches } = DOCUMENT
    expect(
      await handoffs({ document: withoutWatches }).watchDestination(READER, 'repo-1', REF, MARKER),
    ).toBeNull()
  })

  test('the marker has to end the text: one that is only mentioned in passing does not count', async () => {
    const watch = { ...DOCUMENT.decisionWatches[0]!, alternatives: `${MARKER} was considered` }
    const { watchDestination } = handoffs({ document: { ...DOCUMENT, decisionWatches: [watch] } })
    expect(await watchDestination(READER, 'repo-1', REF, MARKER)).toBeNull()
  })
})
