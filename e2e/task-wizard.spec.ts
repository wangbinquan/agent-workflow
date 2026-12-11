// RFC-165 (§11.28/§11.29) — /tasks/new unified wizard e2e.
//
//   1. Single-agent + scratch space: wizard chain → task reaches `done`
//      (stub-opencode emits the fixed envelope) → the diff tab is reachable.
//   2. Workgroup + scratch space: wizard chain → the group task reaches a
//      terminal status (engine semantics are locked by backend tests; this
//      chain locks the wizard → engine wiring end-to-end).
//   3. Scheduled agent task (`?schedule=1`): save-as-scheduled becomes the
//      primary action; the saved schedule fires via run-now and produces a
//      task that terminates.
//
// The workflow-arm chain is covered by main.spec.ts (editor deep link +
// legacy-URL redirect), so it is not repeated here.

import { expect, type Page } from '@playwright/test'
import type { DaemonHandle } from './harness'
import { sharedBasicTest as test } from './shared-basic-fixture'

let daemon: DaemonHandle | undefined

test.beforeAll(async ({ daemon: sharedDaemon }) => {
  daemon = sharedDaemon
})

function authHeaders(d: DaemonHandle): Record<string, string> {
  return { Authorization: `Bearer ${d.token}`, 'Content-Type': 'application/json' }
}

function expectOk(res: Response, what: string): void {
  if (!res.ok) throw new Error(`${what} failed: HTTP ${res.status}`)
}

async function pollUntilTerminal(
  d: DaemonHandle,
  taskId: string,
  timeoutMs: number,
): Promise<{ status: string }> {
  const terminal = new Set(['done', 'failed', 'canceled', 'interrupted'])
  const deadline = Date.now() + timeoutMs
  let last: { status: string } = { status: 'pending' }
  while (Date.now() < deadline) {
    const res = await fetch(`${d.baseUrl}/api/tasks/${taskId}`, {
      headers: { Authorization: `Bearer ${d.token}` },
    })
    if (res.ok) {
      last = (await res.json()) as { status: string }
      if (terminal.has(last.status)) return last
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error(
    `task ${taskId} did not reach terminal status in ${timeoutMs}ms; last=${last.status}`,
  )
}

async function primeAuthLocalStorage(page: Page, d: DaemonHandle): Promise<void> {
  await page.addInitScript(
    ({ baseUrl, token }) => {
      try {
        window.localStorage.setItem('agent-workflow.baseUrl', baseUrl)
        window.localStorage.setItem('agent-workflow.token', token)
        window.localStorage.setItem('aw-language', 'en-US')
      } catch {
        // ignore
      }
    },
    { baseUrl: d.baseUrl, token: d.token },
  )
}

async function createStubAgent(d: DaemonHandle, name: string): Promise<string> {
  const res = await fetch(`${d.baseUrl}/api/agents`, {
    method: 'POST',
    headers: authHeaders(d),
    body: JSON.stringify({
      name,
      description: 'rfc165 e2e stub agent',
      outputs: ['answer'],
      readonly: true,
      bodyMd: '',
    }),
  })
  expectOk(res, `create agent ${name}`)
  return ((await res.json()) as { id: string }).id
}

test.describe('RFC-165 — /tasks/new wizard', () => {
  test('agent + scratch: wizard chain reaches done and the diff tab opens', async ({ page }) => {
    const d = daemon!
    const agentId = await createStubAgent(d, 'wizard-scratch-agent')
    await primeAuthLocalStorage(page, d)

    // Deep link with the agent pre-picked lands on Step 2 (workspace).
    await page.goto(`${d.baseUrl}/tasks/new?kind=agent&agentId=${agentId}`)
    await expect(page.getByTestId('task-wizard')).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('wizard-space-scratch').click()
    await page.getByTestId('stepper-next').click()

    // Step 3 — name + description (the prompt).
    await page.fill('[data-testid="wizard-task-name"]', 'wizard-agent-scratch')
    await page.fill('[data-testid="wizard-description"]', 'say hello into the envelope')
    await page.getByTestId('stepper-next').click()

    // Step 4 — confirm shows the picks; launch.
    await expect(page.getByTestId('wizard-summary-space')).toContainText(/scratch/i)
    await page.getByTestId('wizard-launch').click()
    await page.waitForURL(/\/tasks\/[A-Z0-9]{26}$/i, { timeout: 15_000 })
    const taskId = page.url().match(/\/tasks\/([A-Z0-9]{26})/i)![1]!

    const final = await pollUntilTerminal(d, taskId, 60_000)
    expect(final.status).toBe('done')

    // The diff tab is reachable (scratch delivery surface — empty diff is
    // fine, the stub writes no files). PageSectionNav is container-responsive,
    // so exercise whichever semantic presentation owns the current width.
    const sectionNav = page.locator('.task-detail__workspace > .page-section-nav')
    await expect(sectionNav).toBeVisible()
    if ((await sectionNav.getAttribute('data-mode')) === 'compact') {
      await page.getByTestId('task-detail-compact-select').click()
      await page.getByRole('option', { name: 'Worktree diff', exact: true }).click()
    } else {
      await expect(sectionNav).toHaveAttribute('data-inline-layout', 'single-row')
      const groupBox = await sectionNav.locator('.page-section-nav__group-triggers').boundingBox()
      const leafBox = await sectionNav
        .locator('.page-section-nav__active-group-leaves')
        .boundingBox()
      const navBox = await sectionNav.boundingBox()
      expect(groupBox).not.toBeNull()
      expect(leafBox).not.toBeNull()
      expect(navBox).not.toBeNull()
      expect(Math.abs(groupBox!.y - leafBox!.y)).toBeLessThanOrEqual(4)
      expect(navBox!.height).toBeLessThanOrEqual(52)
      await sectionNav
        .locator('.page-section-nav__group-trigger')
        .filter({ hasText: 'Artifacts' })
        .click()
      await page.locator('[data-task-detail-section-link="changes"]').click()
    }
    await expect(page).toHaveURL(/(?:\?|&)tab=changes(?:&|$)/)
    await expect(page.locator('[data-task-detail-section="changes"]')).toBeVisible()
  })

  // RFC-218: an agent that DECLARES input ports launches through a port form —
  // one field per port, no description textarea — and the task lands with the
  // port values riding task.inputs (the host snapshot injects them via the
  // XML port envelope). Zero-port agents keep the description form above.
  test('agent with declared input ports: port form replaces description', async ({ page }) => {
    const d = daemon!
    const res = await fetch(`${d.baseUrl}/api/agents`, {
      method: 'POST',
      headers: authHeaders(d),
      body: JSON.stringify({
        name: 'wizard-ported-agent',
        description: 'rfc218 e2e ported agent',
        outputs: ['answer'],
        inputs: [
          { name: 'report', kind: 'string' },
          { name: 'style_guide', kind: 'string', required: false },
        ],
        readonly: true,
        bodyMd: '',
      }),
    })
    expectOk(res, 'create ported agent')
    const portedAgentId = ((await res.json()) as { id: string }).id
    await primeAuthLocalStorage(page, d)

    await page.goto(`${d.baseUrl}/tasks/new?kind=agent&agentId=${portedAgentId}`)
    await expect(page.getByTestId('task-wizard')).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('wizard-space-scratch').click()
    await page.getByTestId('stepper-next').click()

    // Step 3 — port fields, no description textarea.
    await page.fill('[data-testid="wizard-task-name"]', 'wizard-ported-run')
    await expect(page.getByTestId('wizard-description')).toHaveCount(0)
    await page.getByLabel(/^report/).fill('weekly numbers look fine')
    await page.getByTestId('stepper-next').click()

    await page.getByTestId('wizard-launch').click()
    await page.waitForURL(/\/tasks\/[A-Z0-9]{26}$/i, { timeout: 15_000 })
    const taskId = page.url().match(/\/tasks\/([A-Z0-9]{26})/i)![1]!

    // Wire truth: the task row carries the port values, not a description.
    const taskRes = await fetch(`${d.baseUrl}/api/tasks/${taskId}`, { headers: authHeaders(d) })
    expectOk(taskRes, 'fetch ported task')
    const task = (await taskRes.json()) as { inputs: Record<string, string> }
    expect(task.inputs.report).toBe('weekly numbers look fine')
    expect(task.inputs.description).toBeUndefined()

    const final = await pollUntilTerminal(d, taskId, 60_000)
    expect(final.status).toBe('done')
  })

  test('workgroup + scratch: wizard chain reaches done (real wg envelope)', async ({ page }) => {
    const d = daemon!
    const leadAgentId = await createStubAgent(d, 'wizard-wg-lead')
    const memberAgentId = await createStubAgent(d, 'wizard-wg-member')
    // RFC-187 T11 (audit TRAP-3) — this was a free_collab group, which made the whole
    // test VACUOUS: fc convergence only looks at CARDS, and a member turn that fails
    // creates none, so "no open cards ⇒ done" fired even when the agent never produced a
    // usable envelope. It passed identically with a workgroup-blind stub. leader_worker
    // has teeth: the leader MUST emit a parseable `wg_decision` to ever reach done, so
    // this now genuinely locks the wizard → engine → real-wg-envelope chain.
    const wgRes = await fetch(`${d.baseUrl}/api/workgroups`, {
      method: 'POST',
      headers: authHeaders(d),
      body: JSON.stringify({
        name: 'wizard-squad',
        description: '',
        instructions: '',
        mode: 'leader_worker',
        leaderDisplayName: 'Lead',
        maxRounds: 4,
        // The platform default for completionGate is now ON (a leader-done group
        // parks at awaiting_review for human confirmation). This test only locks
        // the wizard → engine wiring "task terminates", not the gate, so keep the
        // group ungated — otherwise the task parks and never reaches terminal.
        completionGate: false,
        members: [
          { memberType: 'agent', agentId: leadAgentId, displayName: 'Lead' },
          { memberType: 'agent', agentId: memberAgentId, displayName: 'Member' },
        ],
      }),
    })
    expectOk(wgRes, 'create workgroup')
    const workgroup = (await wgRes.json()) as { id: string }

    await primeAuthLocalStorage(page, d)
    await page.goto(`${d.baseUrl}/tasks/new?kind=workgroup&workgroupId=${workgroup.id}`)
    await expect(page.getByTestId('task-wizard')).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('wizard-space-scratch').click()
    await page.getByTestId('stepper-next').click()

    await page.fill('[data-testid="wizard-task-name"]', 'wizard-wg-task')
    await page.fill('[data-testid="wizard-goal"]', 'coordinate one round and finish')
    await page.getByTestId('stepper-next').click()

    await page.getByTestId('wizard-launch').click()
    await page.waitForURL(/\/tasks\/[A-Z0-9]{26}$/i, { timeout: 15_000 })
    const taskId = page.url().match(/\/tasks\/([A-Z0-9]{26})/i)![1]!

    // RFC-187 T11 (audit TRAP-3): this used to accept `['done','failed']` — so a group
    // task that FAILED counted as a pass. That is precisely how production shipped 10
    // workgroup tasks / 0 done without a single red test. The stub is now workgroup-aware
    // (emits a real wg envelope), so the group must actually converge: `failed` is a
    // failure of this test, not an accepted outcome.
    const final = await pollUntilTerminal(d, taskId, 90_000)
    expect(final.status).toBe('done')
  })

  test('scheduled agent (?schedule=1): save-as-scheduled is primary; run-now fires a task', async ({
    page,
  }) => {
    const d = daemon!
    const agentId = await createStubAgent(d, 'wizard-sched-agent')
    await primeAuthLocalStorage(page, d)

    await page.goto(`${d.baseUrl}/tasks/new?schedule=1&kind=agent&agentId=${agentId}`)
    await expect(page.getByTestId('task-wizard')).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('wizard-space-scratch').click()
    await page.getByTestId('stepper-next').click()

    await page.fill('[data-testid="wizard-task-name"]', 'wizard-sched-task')
    await page.fill('[data-testid="wizard-description"]', 'nightly stub poke')
    await page.getByTestId('stepper-next').click()

    // Primary action is save-as-scheduled in schedule mode.
    const saveBtn = page.getByTestId('wizard-save-scheduled')
    await expect(saveBtn).toHaveClass(/btn--primary/)
    await saveBtn.click()

    await page.fill('[data-testid="schedule-name"]', 'wizard nightly')
    await page.getByTestId('schedule-save').click()
    await page.waitForURL(/\/scheduled$/, { timeout: 10_000 })

    // The saved schedule carries the agent kind; run-now produces a task.
    const listRes = await fetch(`${d.baseUrl}/api/scheduled-tasks`, {
      headers: { Authorization: `Bearer ${d.token}` },
    })
    expectOk(listRes, 'list schedules')
    const rows = (await listRes.json()) as Array<{ id: string; name: string; launchKind: string }>
    const sched = rows.find((r) => r.name === 'wizard nightly')
    expect(sched).toBeDefined()
    expect(sched!.launchKind).toBe('agent')

    try {
      const runRes = await fetch(`${d.baseUrl}/api/scheduled-tasks/${sched!.id}/run-now`, {
        method: 'POST',
        headers: authHeaders(d),
      })
      expectOk(runRes, 'run-now')
      const run = (await runRes.json()) as { taskId: string }
      expect(run.taskId).toBeTruthy()

      const final = await pollUntilTerminal(d, run.taskId, 60_000)
      expect(final.status).toBe('done')
    } finally {
      await fetch(`${d.baseUrl}/api/scheduled-tasks/${sched!.id}`, {
        method: 'DELETE',
        headers: authHeaders(d),
      })
    }
  })
})
