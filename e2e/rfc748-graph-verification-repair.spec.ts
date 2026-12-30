// RFC-748: a candidate that fails its verification, on the built program from the page to the merge request. Every part
// has tests of its own; this one catches parts that do not fit together: a log that never reaches the tool, a repair
// that replaces the work of the first round, a merge request that is described by the round that failed.
// Only the answers of the model and the code host are fixtures. The model can repair the work only with the log it is given.
import { SYSTEM_MOCK_CODE_HOST_TOKEN, SystemMockClient } from '@agent-workflow/system-mocks'
import { clarifyAnswerBasis, clarifyQuestionSetKey } from '../packages/shared/src/clarifyMindmap'
import type { ClarifyQuestion } from '../packages/shared/src/schemas/clarify'
import type {
  GraphDesignDocument,
  GraphImplementationBasis,
} from '../packages/shared/src/schemas/graphDesign'
import type { GraphVerificationRepair } from '../packages/shared/src/schemas/graphReview'
import { pressEnter } from './helpers/pressEnter'
import {
  createGraphDevelopmentSuite,
  type GraphDevelopmentCaseProjection,
  type GraphDevelopmentWorkspace,
} from './helpers/rfc396GraphDevelopment'
import { expect, sharedGraphDevelopmentTest as test } from './shared-graph-development-fixture'

test.setTimeout(600_000)

const suite = createGraphDevelopmentSuite('repair')
const TEST_REF = 'graph-result.test.cjs#graph-result-test'

test.beforeAll(async ({ graphDevelopmentDaemon }) => {
  await suite.setup(process.env.RFC396_E2E_HOME ? undefined : graphDevelopmentDaemon)
})

test.afterAll(async () => {
  await suite.teardown()
})

/** A verification profile that runs the check the implementation brings along. */
async function publishProfile(): Promise<string> {
  const base = '/api/code/verification-profiles'
  const { id } = await suite.api<{ id: string }>(base, {
    name: `Result check ${suite.tag}`,
    draft: {
      schemaVersion: 1,
      steps: [
        {
          stepId: 'result-check',
          programRef: process.platform === 'win32' ? 'repo:verify.cmd' : 'repo:verify',
          argsRef: null,
          timeoutMs: 30_000,
          networkProfileRef: 'none@1',
          successExitCodes: [0],
          evidenceSelectors: [{ kind: 'stdout-tail', value: 16_384 }],
        },
      ],
      stopPolicy: 'first-failure',
      maxParallel: 1,
    },
  })
  await suite.api(`${base}/${encodeURIComponent(id)}/publish`, {})
  return id
}

async function answerQuestions(taskId: string): Promise<void> {
  const [pending] = await suite.api<{ intermediaryNodeRunId: string }[]>(
    `/api/clarify?status=awaiting_human&taskId=${taskId}`,
  )
  const path = `/api/clarify/${pending!.intermediaryNodeRunId}`
  const round = await suite.api<{ iteration: number; questions: ClarifyQuestion[] }>(path)
  await suite.api(`${path}/answers`, {
    ifMatchIteration: round.iteration,
    questionSetKey: clarifyQuestionSetKey(round.questions),
    answers: round.questions.map((question) => {
      const answer = {
        questionId: question.id,
        selectedOptionIndices: [],
        selectedOptionLabels: [],
        customText: 'Keep exceptions explicit',
        decision: { status: 'provisional' as const, uncertainty: 'Nobody has looked at them yet' },
      }
      return { ...answer, confirmedBasis: clarifyAnswerBasis(question, answer) }
    }),
  })
}

test('RFC-748 a failed candidate is repaired from the page, verified again and delivered with all its work', async ({
  page,
}) => {
  const request = (name: string) => `${suite.tag}:${name}`
  const patient = { timeout: 180_000, intervals: [200, 500, 1_000] }
  const profileId = await publishProfile()
  const caseId = (
    await suite.api<{ case: { id: string } }>(
      `/api/digital-employees/${suite.getEmployeeId()}/cases`,
      {
        name: 'Repair a failed candidate',
        kind: 'body',
        body: 'Repair: the result says that it is implemented.',
        externalId: null,
        target: { repositoryId: suite.getRepositoryId() },
        uploads: [],
        executionOptions: {},
        advanced: { typeOptions: {} },
        idempotencyKey: request('case'),
      },
    )
  ).case.id
  let designId = ''
  await expect
    .poll(async () => {
      const design = await suite.api<{ id: string } | null>(`/api/employee-cases/${caseId}/design`)
      return (designId = design?.id ?? '')
    }, patient)
    .not.toBe('')
  const base = `/api/development-designs/${encodeURIComponent(designId)}`
  const workspace = () =>
    suite.api<Omit<GraphDevelopmentWorkspace, 'document'> & { document: GraphDesignDocument }>(base)

  // The way to an approved design has its own journeys, so it is walked without the page.
  await expect
    .poll(async () => (await workspace()).host.editableClarify?.taskId ?? '', patient)
    .not.toBe('')
  await answerQuestions((await workspace()).host.editableClarify!.taskId)
  await expect.poll(async () => (await workspace()).host.executionRef, patient).toBeNull()
  const document = structuredClone((await workspace()).document)
  const profile = (
    await suite.api<{ id: string; revision: number; digest: string }[]>(
      `${base}/verification-profiles`,
    )
  ).find((item) => item.id === profileId)!
  document.obligations.find((item) => item.id === 'acceptance')!.verification = {
    kind: 'execution',
    profileRef: { id: profile.id, revision: profile.revision, digest: profile.digest },
    testRefs: [TEST_REF],
  }
  await suite.api(`${base}/changes`, {
    requestId: request('profile'),
    expectedRevision: document.revision,
    document,
    confirmIds: ['acceptance'],
  })
  const { basis } = await suite.api<{ basis: GraphImplementationBasis }>(
    `${base}/baseline-previews`,
    {
      requestId: request('basis'),
      expectedRevision: (await workspace()).document.revision,
      includedElementIds: ['requirement'],
    },
  )
  await suite.api(`${base}/review-requests`, { requestId: request('review'), basisId: basis.id })
  let review: { nodeRunId: string; reviewIteration: number; taskId: string } | undefined
  await expect
    .poll(async () => {
      const { executionRef } = (await workspace()).host
      const pending = await suite.api<NonNullable<typeof review>[]>('/api/reviews?status=pending')
      review = pending.find((item) => item.taskId === executionRef)
      return Boolean(review)
    }, patient)
    .toBe(true)
  await suite.api(`/api/reviews/${review!.nodeRunId}/decision`, {
    decision: 'approved',
    reviewIteration: review!.reviewIteration,
  })
  const approvals = async () =>
    (await workspace()).executionLinks.flatMap(({ receipt }) =>
      receipt?.decision === 'approved' ? [receipt.id] : [],
    )
  await expect.poll(async () => (await approvals()).length, patient).toBe(1)
  await suite.api(`${base}/implementation-requests`, {
    requestId: request('implementation'),
    basisId: basis.id,
    reviewReceiptId: (await approvals())[0],
  })
  const repair = async () =>
    (
      await suite.api<{ snapshot: { repair: GraphVerificationRepair | null } }>(
        `${base}/acceptance-review`,
      )
    ).snapshot.repair
  await expect.poll(async () => (await repair())?.state, patient).toBe('available')
  expect((await repair())!.failures).toMatchObject([
    { kind: 'step-failed', step: 'result-check', exitCode: 3 },
  ])

  await suite.open(page, caseId)
  const notice = page.getByTestId('graph-repair-notice')
  await expect(notice).toContainText('1 item can go to the implementing tool')
  await notice.scrollIntoViewIfNeeded()
  await page.screenshot({ path: test.info().outputPath('repair-notice.png') })
  await pressEnter(
    notice.getByRole('button', { name: 'Hand the failures to the implementing tool', exact: true }),
  )
  const dialog = page.getByRole('dialog', { name: 'Repair the failed verification', exact: true })
  await expect(dialog).toContainText('result-check')
  await dialog.screenshot({ path: test.info().outputPath('repair-window.png') })
  const answered = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      response.url().endsWith(`${base}/implementation-requests`),
  )
  await pressEnter(dialog.getByRole('button', { name: 'Start repair', exact: true }))
  expect((await answered).ok()).toBe(true)
  await expect(dialog).toBeHidden()
  // From here on nobody does anything: the platform repairs, verifies and delivers.
  await expect(notice.getByRole('button')).toHaveCount(0)

  const delivery = async () =>
    (await suite.api<GraphDevelopmentCaseProjection>(`/api/employee-cases/${caseId}`)).detail
      .delivery
  await expect.poll(async () => (await delivery())?.status, patient).toBe('active')
  await expect(notice).toHaveCount(0, { timeout: 30_000 })
  await expect(page.getByTestId('graph-delivery-care')).toContainText((await delivery())!.ref)
  expect(await repair()).toBeNull()
  // The approval of the design was enough for both rounds.
  expect(await approvals()).toHaveLength(1)
  expect(
    (await workspace()).executionLinks.filter((link) => link.kind === 'implementation'),
  ).toHaveLength(2)

  const { sourceBranch, headSha } = (await delivery())!
  const mocks = new SystemMockClient(
    process.env.AW_SYSTEM_MOCK_CONTROL_URL!,
    process.env.AW_SYSTEM_MOCK_CONTROL_TOKEN!,
  )
  const mergeRequests = (await mocks.snapshot()).codeHosts
    .find((host) => host.projectPath === suite.projectPath)!
    .mergeRequests.filter((item) => item.sourceBranch === sourceBranch)
  expect(mergeRequests).toHaveLength(1)
  expect(mergeRequests[0]).toMatchObject({ headSha, title: 'Implemented graph result' })
  expect(mergeRequests[0]!.description).toContain('The result, its test and its notes')
  const delivered = async (path: string) => {
    const response = await fetch(
      `${process.env.AW_SYSTEM_MOCK_GITLAB_API_BASE_URL}/projects/${encodeURIComponent(suite.projectPath)}/repository/files/${encodeURIComponent(path)}/raw?ref=${headSha}`,
      { headers: { 'PRIVATE-TOKEN': SYSTEM_MOCK_CODE_HOST_TOKEN } },
    )
    expect(response.ok, path).toBe(true)
    return await response.text()
  }
  expect(await delivered('graph-result.cjs')).toBe("exports.result = () => 'implemented'\n")
  expect(await delivered('graph-notes.md')).toBe('Written by the first round\n')
  expect(await delivered('graph-result.test.cjs')).toContain('graph-result-test')
})
