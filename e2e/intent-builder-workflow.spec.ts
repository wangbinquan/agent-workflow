// RFC-634: companion spec split from `e2e/intent-builder.spec.ts` so workflow
// draft graph preview and nested cyclic wrapper layout run in parallel with the
// agent workbench / a11y / touch cases.

import type { Page } from '@playwright/test'
import { expect, sharedIntentTest as test, type DaemonHandle } from './shared-intent-fixture'

test.describe.configure({ mode: 'serial' })

async function deleteWorkflowIfPresent(daemon: DaemonHandle, name: string): Promise<void> {
  const headers = { Authorization: `Bearer ${daemon.token}` }
  const res = await fetch(`${daemon.baseUrl}/api/workflows`, { headers })
  if (!res.ok) return
  const rows = (await res.json()) as Array<{ id: string; name: string }>
  for (const row of rows.filter((item) => item.name === name)) {
    await fetch(`${daemon.baseUrl}/api/workflows/${encodeURIComponent(row.id)}`, {
      method: 'DELETE',
      headers,
    })
  }
}

async function deleteAgentIfPresent(daemon: DaemonHandle, name: string): Promise<void> {
  const headers = { Authorization: `Bearer ${daemon.token}` }
  const res = await fetch(`${daemon.baseUrl}/api/agents`, { headers })
  if (!res.ok) return
  const rows = (await res.json()) as Array<{ id: string; name: string }>
  for (const row of rows.filter((item) => item.name === name)) {
    await fetch(`${daemon.baseUrl}/api/agents/${encodeURIComponent(row.id)}`, {
      method: 'DELETE',
      headers,
    })
  }
}

async function authPage(page: Page, targetDaemon: DaemonHandle): Promise<void> {
  await page.addInitScript(
    ([baseUrl, token]) => {
      window.localStorage.setItem('agent-workflow.baseUrl', baseUrl)
      window.localStorage.setItem('agent-workflow.token', token)
      window.localStorage.setItem('aw-language', 'en-US')
    },
    [targetDaemon.baseUrl, targetDaemon.token] as const,
  )
}

/** Create a session through the UI and wait until the draft panel appears. */
async function createSessionAndAwaitDraft(
  page: Page,
  message: string,
  targetDaemon: DaemonHandle,
): Promise<void> {
  await page.goto(`${targetDaemon.baseUrl}/intent`)
  const inlineComposer = page.getByTestId('intent-create-inline')
  await inlineComposer.getByTestId('intent-create-message').fill(message)
  await inlineComposer.getByRole('button', { name: 'Start building' }).click()
  // Post-create navigation lands on /intent/:id; the 1.5s refetch loop keeps
  // polling while the stubbed turn runs.
  await page.waitForURL(/\/intent\/[0-9A-Z]+/i)
  await expect(page.getByTestId('intent-draft')).toBeVisible({ timeout: 30_000 })
}

test('workflow draft makes the node graph a primary, expandable review surface', async ({
  page,
  intentDaemon,
}, testInfo) => {
  const workflowDaemon = intentDaemon
  await deleteWorkflowIfPresent(workflowDaemon, 'e2e-workflow-preview')
  await deleteAgentIfPresent(workflowDaemon, 'e2e-workflow-worker')
  try {
    await authPage(page, workflowDaemon)
    await createSessionAndAwaitDraft(
      page,
      'build a request-to-worker workflow <!-- stub-variant:workflow --> <!-- stub-layout:overlap -->',
      workflowDaemon,
    )

    const build = page.getByTestId('intent-build-workspace')
    const review = page.getByTestId('intent-review-workspace')
    const workflowPreview = page.getByTestId('intent-preview-workflow')
    const inlineCanvas = page.getByTestId('intent-preview-canvas')
    await expect(page.getByTestId('intent-journey-state')).toContainText('Step 3 of 4')
    await expect(page.getByTestId('intent-journey-state')).toContainText('Review')
    await expect(page.getByText('Active', { exact: true })).toHaveCount(0)
    await page
      .getByTestId('intent-op-outline-item')
      .filter({ hasText: 'e2e-workflow-preview' })
      .click()
    await expect(workflowPreview).toBeVisible()
    await expect(page.getByText('3 nodes')).toBeVisible()
    await expect(page.getByText('2 edges')).toBeVisible()

    const sessionId = new URL(page.url()).pathname.split('/').at(-1)!
    const authHeaders = { Authorization: `Bearer ${workflowDaemon.token}` }
    const detailResponse = await fetch(
      `${workflowDaemon.baseUrl}/api/intent-sessions/${encodeURIComponent(sessionId)}`,
      { headers: authHeaders },
    )
    expect(detailResponse.ok).toBe(true)
    const detail = (await detailResponse.json()) as {
      currentDraft: {
        changeset: {
          ops: Array<{
            resourceType: string
            payload: {
              definition?: {
                nodes: Array<{ id: string; position?: { x: number; y: number }; size?: unknown }>
              }
            }
          }>
        }
      }
    }
    const draftDefinition = detail.currentDraft.changeset.ops.find(
      (op) => op.resourceType === 'workflow',
    )?.payload.definition
    expect(draftDefinition).toBeTruthy()
    const draftPositions = new Map(
      draftDefinition!.nodes.map((node) => [node.id, node.position!] as const),
    )
    expect(Math.min(...[...draftPositions.values()].map((position) => position.x))).toBe(80)
    expect(Math.min(...[...draftPositions.values()].map((position) => position.y))).toBe(80)
    expect(draftPositions.get('worker')!.x).toBeLessThan(draftPositions.get('reviewer')!.x)
    expect(draftPositions.get('reviewer')!.x).toBeLessThan(draftPositions.get('final_output')!.x)

    const previewNodes = await inlineCanvas.locator('.react-flow__node').evaluateAll((nodes) =>
      nodes.map((node) => {
        const rect = node.getBoundingClientRect()
        return {
          id: node.getAttribute('data-id'),
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
        }
      }),
    )
    const previewById = new Map(previewNodes.map((node) => [node.id, node]))
    expect(previewById.get('worker')!.right).toBeLessThan(previewById.get('reviewer')!.left)
    expect(previewById.get('reviewer')!.right).toBeLessThan(previewById.get('final_output')!.left)

    const desktopGeometry = await page.evaluate(() => {
      const build = document.querySelector<HTMLElement>('[data-testid="intent-build-workspace"]')
      const review = document.querySelector<HTMLElement>('[data-testid="intent-review-workspace"]')
      const canvas = document.querySelector<HTMLElement>('[data-testid="intent-preview-canvas"]')
      if (build === null || review === null || canvas === null) return null
      return {
        buildWidth: build.getBoundingClientRect().width,
        reviewWidth: review.getBoundingClientRect().width,
        canvasHeight: canvas.getBoundingClientRect().height,
        canvasWidth: canvas.getBoundingClientRect().width,
      }
    })
    expect(desktopGeometry).not.toBeNull()
    expect(desktopGeometry!.reviewWidth).toBeGreaterThan(desktopGeometry!.buildWidth)
    expect(desktopGeometry!.canvasWidth).toBeGreaterThan(440)
    expect(desktopGeometry!.canvasHeight).toBeGreaterThanOrEqual(350)
    await testInfo.attach('intent-workflow-desktop', {
      body: await page.screenshot(),
      contentType: 'image/png',
    })

    await page.getByRole('button', { name: 'Open large preview' }).click()
    const dialog = page.getByTestId('intent-preview-canvas-dialog')
    await expect(dialog).toBeVisible()
    await expect(page.getByTestId('intent-preview-canvas-expanded')).toBeVisible()
    await dialog.getByRole('button', { name: 'Close' }).click()

    await page.setViewportSize({ width: 390, height: 844 })
    // The reserved generation may settle before or after navigation, so the
    // first detail load legitimately initializes Build (while generating) or
    // Review (once the draft is ready) — the same race the a11y/mobile probe
    // handles (c3146c36). This probe owns the mobile Build workspace, so select
    // Build explicitly instead of racing the agent turn. The "live refresh must
    // not steal the tab" invariant (design §0A.3) is guaranteed by the product's
    // initializedWorkspaceSessionRef guard (intent.detail.tsx), not re-raced here.
    const buildTab = page.getByRole('tab', { name: 'Build workspace' })
    await expect(buildTab).toBeVisible()
    await buildTab.click()
    await expect(buildTab).toHaveAttribute('aria-selected', 'true')
    await expect(build).toBeVisible()
    await expect(review).toBeHidden()
    await expect(inlineCanvas).toBeHidden()
    await page.getByRole('tab', { name: 'Draft review workspace' }).click()
    await expect(review).toBeVisible()
    await expect(build).toBeHidden()
    await expect(inlineCanvas).toBeVisible()
    const mobileGeometry = await page.evaluate(() => {
      const content = document.querySelector<HTMLElement>('.content')
      const build = document.querySelector<HTMLElement>('[data-testid="intent-build-workspace"]')
      const review = document.querySelector<HTMLElement>('[data-testid="intent-review-workspace"]')
      const canvas = document.querySelector<HTMLElement>('[data-testid="intent-preview-canvas"]')
      const tabs = document.querySelector<HTMLElement>('.intent-session__mobile-tabs')
      const tabsViewport = tabs?.parentElement
      if (content === null || build === null || review === null || canvas === null) return null
      const reviewRect = review.getBoundingClientRect()
      return {
        hasHorizontalOverflow: content.scrollWidth > content.clientWidth,
        panelsRemainMounted: build.isConnected && review.isConnected,
        canvasFitsReview: canvas.getBoundingClientRect().width <= reviewRect.width,
        tabsFillViewport:
          tabs !== null &&
          tabsViewport !== null &&
          tabsViewport !== undefined &&
          Math.abs(
            tabs.getBoundingClientRect().width - tabsViewport.getBoundingClientRect().width,
          ) <= 2,
      }
    })
    expect(mobileGeometry).toEqual({
      hasHorizontalOverflow: false,
      panelsRemainMounted: true,
      canvasFitsReview: true,
      tabsFillViewport: true,
    })
    await testInfo.attach('intent-workflow-mobile', {
      body: await page.screenshot(),
      contentType: 'image/png',
    })

    await page.getByRole('tab', { name: 'Build workspace' }).click()
    await expect(build).toBeVisible()
    await expect(review).toBeHidden()

    // Commit the exact reviewed draft, then prove the resource row and editor
    // consume the same persisted geometry rather than running a second layout.
    await page.setViewportSize({ width: 1280, height: 800 })
    await expect(review).toBeVisible()
    await page.getByTestId('intent-open-commit').click()
    await page.getByTestId('intent-commit-next').click()
    await page.getByTestId('intent-commit-next').click()
    await page.getByTestId('intent-commit-submit').click()
    await expect(page.getByText('Committed', { exact: false }).first()).toBeVisible({
      timeout: 30_000,
    })

    const workflowsResponse = await fetch(`${workflowDaemon.baseUrl}/api/workflows`, {
      headers: authHeaders,
    })
    expect(workflowsResponse.ok).toBe(true)
    const workflows = (await workflowsResponse.json()) as Array<{ id: string; name: string }>
    const committed = workflows.find((workflow) => workflow.name === 'e2e-workflow-preview')
    expect(committed).toBeTruthy()
    const workflowResponse = await fetch(
      `${workflowDaemon.baseUrl}/api/workflows/${encodeURIComponent(committed!.id)}`,
      { headers: authHeaders },
    )
    expect(workflowResponse.ok).toBe(true)
    const workflow = (await workflowResponse.json()) as {
      definition: {
        nodes: Array<{ id: string; position?: { x: number; y: number }; size?: unknown }>
      }
    }
    expect(
      workflow.definition.nodes.map((node) => ({
        id: node.id,
        position: node.position,
        size: node.size,
      })),
    ).toEqual(
      draftDefinition!.nodes.map((node) => ({
        id: node.id,
        position: node.position,
        size: node.size,
      })),
    )

    await page.goto(`${workflowDaemon.baseUrl}/workflows/${committed!.id}`)
    await expect(page.locator('.react-flow__node')).toHaveCount(3)
    const editorNodes = await page.locator('.react-flow__node').evaluateAll((nodes) =>
      nodes.map((node) => {
        const rect = node.getBoundingClientRect()
        return { id: node.getAttribute('data-id'), left: rect.left, right: rect.right }
      }),
    )
    const editorById = new Map(editorNodes.map((node) => [node.id, node]))
    expect(editorById.get('worker')!.right).toBeLessThan(editorById.get('reviewer')!.left)
    expect(editorById.get('reviewer')!.right).toBeLessThan(editorById.get('final_output')!.left)
  } finally {
    await deleteWorkflowIfPresent(workflowDaemon, 'e2e-workflow-preview')
    await deleteAgentIfPresent(workflowDaemon, 'e2e-workflow-worker')
  }
})

test('RFC-302 nested wrappers and a legal loop cycle remain commit-ready and geometry-exact', async ({
  page,
  intentDaemon,
}) => {
  const nestedDaemon = intentDaemon
  await deleteWorkflowIfPresent(nestedDaemon, 'e2e-nested-cycle-workflow')
  await deleteAgentIfPresent(nestedDaemon, 'e2e-nested-cycle-worker')
  try {
    await authPage(page, nestedDaemon)
    await createSessionAndAwaitDraft(
      page,
      'build a nested cyclic loop workflow <!-- stub-variant:workflow --> <!-- stub-layout:nested-cycle -->',
      nestedDaemon,
    )
    await page
      .getByTestId('intent-op-outline-item')
      .filter({ hasText: 'e2e-nested-cycle-workflow' })
      .click()
    await expect(
      page.getByTestId('intent-preview-canvas').locator('.react-flow__node'),
    ).toHaveCount(4)

    const sessionId = new URL(page.url()).pathname.split('/').at(-1)!
    const authHeaders = { Authorization: `Bearer ${nestedDaemon.token}` }
    const detailResponse = await fetch(
      `${nestedDaemon.baseUrl}/api/intent-sessions/${encodeURIComponent(sessionId)}`,
      { headers: authHeaders },
    )
    expect(detailResponse.ok).toBe(true)
    const detail = (await detailResponse.json()) as {
      currentDraft: {
        validation: { errors: string[] }
        changeset: {
          ops: Array<{
            resourceType: string
            payload: {
              definition?: {
                nodes: Array<{
                  id: string
                  kind: string
                  position?: { x: number; y: number }
                  size?: { width: number; height: number }
                }>
                edges: Array<{ id: string }>
              }
            }
          }>
        }
      }
    }
    expect(detail.currentDraft.validation.errors).toEqual([])
    const draftDefinition = detail.currentDraft.changeset.ops.find(
      (op) => op.resourceType === 'workflow',
    )?.payload.definition
    expect(draftDefinition).toBeTruthy()
    expect(draftDefinition!.edges.map((edge) => edge.id)).toEqual([
      'a_to_b',
      'b_to_a',
      'git_to_loop',
    ])
    const byId = new Map(draftDefinition!.nodes.map((node) => [node.id, node] as const))
    const outer = byId.get('outer_loop')!
    const inner = byId.get('git_scope')!
    const workerA = byId.get('worker_a')!
    const workerB = byId.get('worker_b')!
    expect(outer.position).toEqual({ x: 80, y: 80 })
    expect(outer.size).toBeTruthy()
    expect(inner.position).toBeTruthy()
    expect(inner.size).toBeTruthy()
    expect(inner.position!.x).toBeGreaterThan(outer.position!.x)
    expect(inner.position!.y).toBeGreaterThan(outer.position!.y)
    expect(inner.position!.x + inner.size!.width).toBeLessThan(
      outer.position!.x + outer.size!.width,
    )
    expect(inner.position!.y + inner.size!.height).toBeLessThan(
      outer.position!.y + outer.size!.height,
    )
    expect(workerA.position!.x).not.toBe(workerB.position!.x)

    await page.getByTestId('intent-open-commit').click()
    await page.getByTestId('intent-commit-next').click()
    await page.getByTestId('intent-commit-next').click()
    await page.getByTestId('intent-commit-submit').click()
    await expect(page.getByText('Committed', { exact: false }).first()).toBeVisible({
      timeout: 30_000,
    })

    const workflowsResponse = await fetch(`${nestedDaemon.baseUrl}/api/workflows`, {
      headers: authHeaders,
    })
    expect(workflowsResponse.ok).toBe(true)
    const workflows = (await workflowsResponse.json()) as Array<{ id: string; name: string }>
    const committed = workflows.find((workflow) => workflow.name === 'e2e-nested-cycle-workflow')
    expect(committed).toBeTruthy()
    const workflowResponse = await fetch(
      `${nestedDaemon.baseUrl}/api/workflows/${encodeURIComponent(committed!.id)}`,
      { headers: authHeaders },
    )
    expect(workflowResponse.ok).toBe(true)
    const workflow = (await workflowResponse.json()) as {
      definition: typeof draftDefinition
    }
    expect(
      workflow.definition!.nodes.map((node) => ({
        id: node.id,
        position: node.position,
        size: node.size,
      })),
    ).toEqual(
      draftDefinition!.nodes.map((node) => ({
        id: node.id,
        position: node.position,
        size: node.size,
      })),
    )
  } finally {
    await deleteWorkflowIfPresent(nestedDaemon, 'e2e-nested-cycle-workflow')
    await deleteAgentIfPresent(nestedDaemon, 'e2e-nested-cycle-worker')
  }
})
