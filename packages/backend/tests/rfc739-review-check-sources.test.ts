// RFC-739 (design §2.1): what a review check knows about the comment it began with — the task's repository as it is now, or,
// once the workspace is gone, only the archived document together with the case behind it. The assembly root used to join
// the two answers; now the memory application asks the review runs for both.
import { describe, expect, test } from 'bun:test'
import {
  createCheckSources,
  type CheckSourcesInput,
} from '@/modules/memory/application/reviewCheckSources'
import { sha256Hex } from '@/platform/contracts/hash'
import { author, source as archived, taskTarget } from './helpers/reviewExperiment'

const ref = { taskId: 'origin', repoId: 'repo', docVersionId: 'v1', commentId: 'c1' }
const BODY = 'the reviewed document'

type Runs = CheckSourcesInput['runs']

/** The archive holds one comment on a readable document; `asked` lists what the review runs were asked. */
function sourcesWith(runs: Partial<Runs>, body: string | null = BODY) {
  const asked: unknown[][] = []
  const answers: Runs = {
    visible: async () => true,
    target: async (_actor, wanted) => ({
      target: taskTarget(wanted.taskId, wanted.paths),
      files: [],
    }),
    commentOrigin: async () => undefined,
    ...runs,
  }
  const recorded: Runs = {
    visible: (actor, taskId) => {
      asked.push(['visible', taskId])
      return answers.visible(actor, taskId)
    },
    target: (actor, wanted) => {
      asked.push(['target', wanted])
      return answers.target(actor, wanted)
    },
    commentOrigin: (actor, taskId, repoId) => {
      asked.push(['origin', taskId, repoId])
      return answers.commentOrigin(actor, taskId, repoId)
    },
  }
  const { source } = createCheckSources({
    runs: recorded,
    archives: {
      committedComment: async (wanted: { readonly commentId: string }) =>
        wanted.commentId === ref.commentId
          ? {
              bodyPath: 'docs/v1.md',
              comment: archived.comment,
              decision: archived.decision,
              versionIndex: archived.versionIndex,
              nodeId: archived.nodeId,
              nodeRunId: 'run-1',
            }
          : null,
    },
    readBody: async (path: string) => {
      if (body === null || path !== 'docs/v1.md') throw new Error('no such document')
      return body
    },
  } as unknown as CheckSourcesInput)
  return { source, asked }
}
const gone: Runs['target'] = async () => {
  throw new Error('the workspace is gone')
}
const option = { id: 'origin', name: 'The case', startedAt: 1 }

describe('the comment a review check begins with', () => {
  test('carries the repository as it is now, asked for as a whole', async () => {
    const { source, asked } = sourcesWith({})
    expect(await source(author, ref)).toMatchObject({
      ...ref,
      comment: archived.comment,
      nodeRunId: 'run-1',
      bodyDigest: sha256Hex(BODY),
      target: taskTarget('origin'),
    })
    expect(asked).toEqual([
      ['visible', 'origin'],
      ['target', { repoId: 'repo', taskId: 'origin', paths: [] }],
    ])
  })

  test('is nothing for somebody who cannot see the task, and nothing else is looked at', async () => {
    const { source, asked } = sourcesWith({ visible: async () => false })
    expect(await source(author, ref)).toBeNull()
    expect(asked).toEqual([['visible', 'origin']])
  })

  test('is nothing when the comment is not in the archive or its document cannot be read', async () => {
    expect(await sourcesWith({}).source(author, { ...ref, commentId: 'c2' })).toBeNull()
    expect(await sourcesWith({}, null).source(author, ref)).toBeNull()
  })

  test('stays a source without files when the workspace is gone and a case stands behind the comment', async () => {
    const { source, asked } = sourcesWith({
      target: gone,
      commentOrigin: async () => ({
        ...option,
        sourceCaseId: 'case-1',
        repos: [{ id: 'repo', name: 'Repository' }],
      }),
    })
    expect(await source(author, ref)).toMatchObject({
      sourceCaseId: 'case-1',
      target: {
        taskId: 'origin',
        repoId: 'repo',
        name: 'The case',
        candidate: '',
        inputDigest: sha256Hex(BODY),
        sourceRef: sha256Hex(JSON.stringify('case-1')),
        files: [],
        limitations: ['source-only'],
      },
    })
    expect(asked.at(-1)).toEqual(['origin', 'origin', 'repo'])
  })

  test('is nothing when the workspace is gone and no case, or none with this repository, stands behind it', async () => {
    for (const origin of [
      undefined,
      { ...option, repos: [{ id: 'repo', name: 'Repository' }] },
      { ...option, sourceCaseId: 'case-1', repos: [{ id: 'other', name: 'Other' }] },
    ])
      expect(
        await sourcesWith({ target: gone, commentOrigin: async () => origin }).source(author, ref),
      ).toBeNull()
  })
})

// RFC-746: the person takes the suggestion over into the form and sends it from there, and a page may not send a NUL.
test('a suggestion with a NUL is offered without it', async () => {
  const suggestions = createCheckSources({
    runtime: {
      resolve: async () => ({
        protocol: 'opencode',
        binaryPath: null,
        model: 'model',
        isSandbox: false,
      }),
    },
    system: {
      bindRuntime: (profile: object) => profile,
      family: {
        workspaces: { capture: () => ({}) },
        retainedContents: { forget: () => {} },
        run: async () => ({
          status: 'ok',
          outputEvidence: { eventTextCapHit: false },
          eventText: JSON.stringify({ name: 'a\0b', constraint: 'fine' }),
        }),
      },
    },
  } as unknown as CheckSourcesInput)
  expect(await suggestions.suggest(archived as never, undefined as never, 'request-1')).toEqual({
    name: 'a\ufffdb',
    constraint: 'fine',
  })
})
