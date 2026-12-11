// RFC-054 W2-3 — xyflow workflow editor interaction e2e.
//
// RFC-634: split with `e2e/workflow-editor-inspector.spec.ts` so canvas
// interactions and palette/responsive/axe/delete lifecycle run in parallel.
//
// LOCKS the editor's keyboard / click / drag user surface:
//   * Editor mounts and renders existing nodes (cold path).
//   * Clicking a node opens its inspector drawer.
//   * Clicking an edge opens its inspector drawer.
//   * Delete key removes a selected node (and its edges).
//   * Backspace also removes (Mac convention).
//   * Drag-from-sidebar drops a new node onto the canvas
//     (HTML5 native drag — Playwright's `dragTo` does NOT fire
//     `dragstart` / `drop` on the draggable palette button, so this test
//     synthesizes the events with `page.evaluate` + DataTransfer).
//   * Drop into the canvas appends a new node row.
//   * The editor accepts undo via Ctrl+Z (RFC-016 wrappers preserved
//     across the undo step).
//   * Multi-select via Ctrl/Cmd-click extends the selection.
//   * Pan via the canvas viewport doesn't break click hit-test (a
//     subtle xyflow bug that affected RFC-016 wrapper-nest before
//     the pan / drag boundary was fixed).
//   * A live wrapper drop preview grows the xyflow shell in place and moves
//     its connected edge before pointer-up.

import { expect, type Page } from '@playwright/test'
import { sharedBasicTest as test } from './shared-basic-fixture'
import { createWorkflowEditorSuite } from './helpers/workflowEditor'

const suite = createWorkflowEditorSuite()

test.setTimeout(60_000)

test.beforeAll(async ({ daemon }) => {
  await suite.setup(daemon)
})

// RFC-199 autosaves every canvas mutation. Each interaction case therefore
// needs its own workflow resource instead of inheriting the previous case's
// deleted/inserted nodes through the shared daemon.
test.beforeEach(async () => {
  await suite.beforeEach()
})

test.afterAll(async () => {
  await suite.teardown()
})

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

test.describe('RFC-054 W2-3 — workflow editor interactions', () => {
  test('editor mounts and renders the 3 seeded nodes', async ({ page }) => {
    await suite.openEditor(page)
    // The 3 nodes are input / agent-single / output. Each gets a
    // .react-flow__node element on mount.
    await expect(page.locator('.react-flow__node')).toHaveCount(3)
  })

  test('port drag keeps NEW and REUSE target feedback visible in overview', async ({ page }) => {
    suite.setWorkflowId(
      await suite.seedWorkflow({
        $schema_version: 4,
        inputs: [
          { kind: 'text', key: 'topic', label: 'Topic', required: true },
          { kind: 'text', key: 'brief', label: 'Brief', required: true },
        ],
        nodes: [
          { id: 'topic', kind: 'input', inputKey: 'topic', position: { x: 0, y: 0 } },
          { id: 'brief', kind: 'input', inputKey: 'brief', position: { x: 0, y: 360 } },
          {
            id: 'target',
            kind: 'agent-single',
            agentId: suite.getSeededAgentAId(),
            agentName: 'w2-3-agent-a',
            promptTemplate: '{{topic}}',
            position: { x: 640, y: 160 },
          },
        ],
        edges: [
          {
            id: 'existing',
            source: { nodeId: 'topic', portName: 'topic' },
            target: { nodeId: 'target', portName: 'topic' },
          },
        ],
      }),
    )
    await suite.openEditor(page)
    await page.getByTestId('workflow-camera-overview').click()
    await expect(page.locator('.workflow-canvas')).toHaveAttribute('data-camera-mode', 'overview')
    await suite.waitForCameraSettled(page)

    const source = page.locator('.react-flow__node[data-id="brief"] .react-flow__handle-right')
    const targetCard = page.locator('.react-flow__node[data-id="target"] .canvas-node')

    const dragAndHold = async (target: ReturnType<Page['locator']>): Promise<void> => {
      const sourceBox = await source.boundingBox()
      const targetBox = await target.boundingBox()
      if (sourceBox === null || targetBox === null)
        throw new Error('connect preview geometry missing')
      await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2)
      await page.mouse.down()
      await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2, {
        steps: 20,
      })
    }

    await dragAndHold(targetCard)
    try {
      await expect(targetCard).toHaveAttribute('data-connect-preview', 'new')
      await expect(targetCard.locator('.canvas-node__port-row--preview')).toBeVisible()
      await expect(page.getByTestId('canvas-connect-badge')).toContainText('New input')
    } finally {
      await page.mouse.up()
    }

    const existingInput = targetCard.locator('.react-flow__handle[data-handleid="topic"]')
    await dragAndHold(existingInput)
    try {
      await expect(targetCard).toHaveAttribute('data-connect-preview', 'reuse')
      await expect(targetCard.locator('.canvas-node__port-row--reuse-target')).toBeVisible()
      await expect(page.getByTestId('canvas-connect-badge')).toContainText('Reuse input')
    } finally {
      await page.mouse.up()
    }
  })

  test('clicking a node selects it (selected class applied)', async ({ page }) => {
    await suite.openEditor(page)
    const firstNode = page.locator('.react-flow__node').first()
    await firstNode.click()
    // xyflow toggles `selected` class on the wrapper.
    await expect(firstNode).toHaveClass(/selected/)
  })

  test('clicking empty canvas clears the selection', async ({ page }) => {
    await suite.openEditor(page)
    const firstNode = page.locator('.react-flow__node').first()
    await firstNode.click()
    await expect(firstNode).toHaveClass(/selected/)

    // Click the renderer pane background — the .react-flow__pane is
    // the click-eater layer underneath nodes/edges.
    await page.locator('.react-flow__pane').click({ position: { x: 50, y: 400 } })
    await expect(firstNode).not.toHaveClass(/selected/)
  })

  test('pressing Backspace with a node selected removes it', async ({ page }) => {
    await suite.openEditor(page)
    const before = await page.locator('.react-flow__node').count()
    expect(before).toBe(3)

    // Click the agent (middle) node + delete it. Avoid deleting
    // input/output which would orphan the wiring.
    const agentNode = page.locator('.react-flow__node').nth(1)
    await agentNode.click()
    await expect(agentNode).toHaveClass(/selected/)
    await page.keyboard.press('Backspace')

    // Node count decreases by 1.
    await expect(page.locator('.react-flow__node')).toHaveCount(2)
  })

  test('Ctrl+Z undoes the deletion (RFC-016 undo invariant)', async ({ page }) => {
    await suite.openEditor(page)
    const agentNode = page.locator('.react-flow__node').nth(1)
    await agentNode.click()
    await page.keyboard.press('Backspace')
    await expect(page.locator('.react-flow__node')).toHaveCount(2)
    await expect(page.getByTestId('workflow-undo')).toBeEnabled()
    await expect(page.locator('.workflow-canvas')).toBeFocused()

    await page.keyboard.press('Control+z')
    await expect(page.locator('.react-flow__node')).toHaveCount(3)
    await expect(page.locator('.react-flow__node').nth(1)).toHaveClass(/selected/)

    await page.keyboard.press('Control+Shift+z')
    await expect(page.locator('.react-flow__node')).toHaveCount(2)
  })

  test('Shift+click extends node selection (xyflow multi-select default)', async ({
    page,
    browserName,
  }) => {
    // Skipped on webkit (Playwright WPE build): `force: true` got past
    // the actionability hit-test but xyflow's Shift modifier handling on
    // webkit doesn't actually extend the selection — the second click
    // deselects the first instead of multi-selecting. Verified in
    // webkit-nightly run 26293636014. The multi-select feature is
    // exercised in production on Chromium (xyflow's primary support
    // matrix); cross-browser parity is xyflow's responsibility.
    test.skip(
      browserName === 'webkit',
      'xyflow Shift+click multi-select not stable on Playwright webkit',
    )
    // CI 40995092376 (Windows): node 0 lacked `selected` after the Shift+click below, then the
    // retry passed. Open in docs/audit-backlog.md (2026-10-30).
    await suite.openEditor(page)
    const nodes = page.locator('.react-flow__node')
    await nodes.nth(0).click()
    // xyflow's default multiSelectionKeyCode is 'Shift' (on non-mac) /
    // 'Meta' (on mac). Playwright on darwin maps Shift correctly via
    // the modifier system; the Shift key works cross-platform.
    await nodes.nth(1).click({ modifiers: ['Shift'] })
    await expect(nodes.nth(0)).toHaveClass(/selected/)
    await expect(nodes.nth(1)).toHaveClass(/selected/)
  })

  test('drag-from-sidebar synthesizes HTML5 drag → new node appended', async ({ page }) => {
    await page.setViewportSize({ width: 1536, height: 900 })
    await suite.openEditor(page)
    const before = await page.locator('.react-flow__node').count()
    expect(before).toBe(3)

    // The five RFC-219 categories stay inside the 240px rail. Their shared
    // TabBar owns horizontal overflow; the editor page itself never does.
    const categories = page.getByTestId('workflow-node-picker-categories')
    await expect(categories).toBeVisible()
    const categoryOverflow = await categories.evaluate((element) => ({
      client: element.clientWidth,
      scroll: element.scrollWidth,
      body: document.body.scrollWidth - document.body.clientWidth,
    }))
    expect(categoryOverflow.scroll).toBeGreaterThan(categoryOverflow.client)
    expect(categoryOverflow.body).toBeLessThanOrEqual(1)

    // The row is a zero-drag click target; its explicit grip owns native
    // HTML5 drag so pointer activation cannot accidentally start a drag.
    const dragGrip = page.locator('.workflow-node-picker__drag-grip').first()
    await expect(dragGrip).toBeVisible()

    // Synthesize an HTML5 drag from the palette item to a canvas
    // location. Playwright's `dragTo` uses the mouse pipeline which
    // skips dragstart/drop event firing for HTML5 drag — we use
    // page.evaluate with a real DataTransfer instead.
    await page.evaluate(() => {
      const src = document.querySelector('.workflow-node-picker__drag-grip') as HTMLElement | null
      const canvas = document.querySelector('.react-flow__pane') as HTMLElement | null
      if (!src || !canvas) throw new Error('palette or canvas missing')
      const box = canvas.getBoundingClientRect()
      const x = box.left + box.width / 2
      const y = box.top + box.height / 2
      const dt = new DataTransfer()
      src.dispatchEvent(
        new DragEvent('dragstart', { dataTransfer: dt, bubbles: true, cancelable: true }),
      )
      // The drop target (canvas .react-flow__pane) needs dragover +
      // drop. preventDefault is required on dragover for drop to fire.
      const over = new DragEvent('dragover', {
        dataTransfer: dt,
        clientX: x,
        clientY: y,
        bubbles: true,
        cancelable: true,
      })
      canvas.dispatchEvent(over)
      const drop = new DragEvent('drop', {
        dataTransfer: dt,
        clientX: x,
        clientY: y,
        bubbles: true,
        cancelable: true,
      })
      canvas.dispatchEvent(drop)
      src.dispatchEvent(new DragEvent('dragend', { dataTransfer: dt, bubbles: true }))
    })

    // The drop handler appends a new node. Count goes up by 1.
    await page.waitForTimeout(300)
    await expect(page.locator('.react-flow__node')).toHaveCount(before + 1)
  })

  test('390px palette click and keyboard activation add one selected node without overflow', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await suite.openEditor(page)
    const nodes = page.locator('.react-flow__node')
    const before = await nodes.count()

    // Pointer/touch-equivalent activation: Add opens the full-screen palette,
    // whose rows are real buttons. Mobile users never depend on HTML5 drag.
    await page.getByTestId('workflow-canvas-add').click()
    const palette = page.getByTestId('workflow-node-picker-dialog')
    await expect(palette).toBeVisible()
    await expect(palette.getByRole('tablist', { name: 'Filter by node type' })).toBeVisible()
    await palette.locator('.editor-sidebar__item').first().click()
    await expect(nodes).toHaveCount(before + 1)
    await expect(page.locator('.react-flow__node.selected')).toHaveCount(1)
    await expect(page.getByTestId('workflow-editor-inspector-surface')).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(1)
    await page.waitForTimeout(100)
    expect(await nodes.count()).toBe(before + 1)

    // Close Inspector (which clears selection), restore the fixture with the
    // visible Undo action, then exercise native keyboard activation. Space
    // must synthesize one click, not double-fire through a custom key handler.
    await page.getByTestId('workflow-editor-inspector-surface').locator('.dialog__close').click()
    await page.getByTestId('workflow-undo').click()
    await expect(nodes).toHaveCount(before)
    await page.getByTestId('workflow-canvas-add').click()
    const keyboardPalette = page.getByTestId('workflow-node-picker-dialog')
    await expect(keyboardPalette).toBeVisible()
    await expect(keyboardPalette.getByTestId('workflow-node-picker-search')).toBeFocused()
    const keyboardItem = keyboardPalette.locator('.editor-sidebar__item').first()
    await keyboardItem.focus()
    await expect(keyboardItem).toBeFocused()
    await page.keyboard.press('Space')
    await expect(nodes).toHaveCount(before + 1)
    await expect(page.locator('.react-flow__node.selected')).toHaveCount(1)
    await expect(page.getByTestId('workflow-editor-inspector-surface')).toBeVisible()
    await page.waitForTimeout(100)
    expect(await nodes.count()).toBe(before + 1)

    const overflow = await page.evaluate(() => ({
      body: document.body.scrollWidth - document.body.clientWidth,
      root: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }))
    expect(overflow.body).toBeLessThanOrEqual(1)
    expect(overflow.root).toBeLessThanOrEqual(1)
  })

  test('390px zero-drag path adds, follows launch validation, connects, and launches', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const wfId = await suite.seedWorkflow({
      $schema_version: 4,
      inputs: [],
      nodes: [],
      edges: [],
    })
    suite.setWorkflowId(wfId)
    await suite.openEditor(page, 0)

    // Empty-state → agent. The canvas-owned picker hands off directly to the
    // single compact Inspector surface after insertion.
    await page.getByTestId('workflow-empty-add-first').click()
    const firstPicker = page.getByTestId('workflow-node-picker-dialog')
    await expect(firstPicker).toBeVisible()
    await firstPicker
      .getByTestId(`workflow-node-picker-item-agent-${suite.getSeededAgentAId()}`)
      .first()
      .click()
    await expect(page.locator('.react-flow__node')).toHaveCount(1)
    let inspector = page.getByTestId('workflow-editor-inspector-surface')
    await expect(inspector).toBeVisible()
    await inspector.locator('.dialog__close').click()

    // Canvas Add → review, still without drag/touch precision gestures. A
    // review without a source edge is intentionally invalid; the seeded agent's
    // markdown output is compatible and the same connection planner repairs it.
    await page.getByTestId('workflow-canvas-add').click()
    const palette = page.getByTestId('workflow-node-picker-dialog')
    await palette.getByTestId('workflow-node-picker-item-kind-review').first().click()
    await expect(page.locator('.react-flow__node')).toHaveCount(2)
    inspector = page.getByTestId('workflow-editor-inspector-surface')
    await expect(inspector).toBeVisible()
    await inspector.locator('.dialog__close').click()

    // The first launch-time validation is intentionally red. Its issue button
    // performs a validation→selection→Inspector handoff rather than leaving a
    // dead list.
    await page.getByRole('button', { name: 'Launch task', exact: true }).click()
    const validationSummary = page.getByTestId('workflow-validation-summary')
    await expect(validationSummary).toBeVisible()
    await expect(validationSummary).not.toContainText('Validated')
    await validationSummary.click()
    const validationDialog = page.getByTestId('workflow-validation-dialog')
    await expect(validationDialog).toBeVisible()
    await validationDialog.locator('.workflow-validation__issue').first().click()
    inspector = page.getByTestId('workflow-editor-inspector-surface')
    await expect(inspector).toBeVisible()

    await expect(inspector.getByTestId('review-source-unwired')).toBeVisible()
    await inspector.locator('.dialog__close').click()
    const producerNode = page.locator('.react-flow__node').filter({ hasText: 'w2-3-agent-a' })
    await producerNode.dispatchEvent('click')
    inspector = page.getByTestId('workflow-editor-inspector-surface')
    await expect(inspector).toBeVisible()
    await inspector.getByTestId('inspector-connect-next').click()
    await expect(page.getByTestId('connection-submit')).toBeVisible()
    await page.getByTestId('connection-target-node').click()
    await page
      .getByRole('option')
      .filter({ hasText: /review/i })
      .click()
    await expect(page.getByTestId('connection-target-port')).toContainText('__review_input__')
    await page.getByTestId('connection-submit').click()
    await expect(page.getByTestId('connection-submit')).toBeHidden()
    await expect(page.getByTestId('workflow-draft-phase')).toHaveText('Saved')
    // Re-open the review the same way: its source summary now names the
    // producer's port.
    if (await inspector.isVisible()) await inspector.locator('.dialog__close').click()
    const reviewNode = page.locator('.react-flow__node').filter({ hasText: /review/i })
    await reviewNode.dispatchEvent('click')
    inspector = page.getByTestId('workflow-editor-inspector-surface')
    await expect(inspector).toBeVisible()
    await expect(inspector.getByTestId('review-source-summary')).toContainText('answer')
    await inspector.locator('.dialog__close').click()
    // Launch validates the exact saved revision through the same fresh gate,
    // then forwards directly to the task wizard when no blocking issue remains.
    await page.getByRole('button', { name: 'Launch task', exact: true }).click()
    await expect(page).toHaveURL(/\/tasks\/new\?/)
    const launchUrl = new URL(page.url())
    expect(launchUrl.searchParams.get('kind')).toBe('workflow')
    expect(launchUrl.searchParams.get('workflow')).toBe(wfId)
    expect(launchUrl.searchParams.get('workflowVersion')).toMatch(/^\d+$/)
  })

  test('canvas pan does not break subsequent click hit-test (RFC-016 pre-fix regression)', async ({
    page,
  }) => {
    await suite.openEditor(page)
    const before = await page.locator('.react-flow__node').count()

    // Pan via mouse drag on the empty pane area.
    await page.mouse.move(200, 400)
    await page.mouse.down()
    await page.mouse.move(400, 500, { steps: 5 })
    await page.mouse.up()

    // After pan, the first node should still be clickable + selectable.
    const firstNode = page.locator('.react-flow__node').first()
    await firstNode.click()
    await expect(firstNode).toHaveClass(/selected/)

    // No nodes were created or deleted by the pan.
    await expect(page.locator('.react-flow__node')).toHaveCount(before)
  })

  test('wrapper drop preview grows the anchored xyflow shell before pointer-up', async ({
    page,
  }) => {
    suite.setWorkflowId(
      await suite.seedWorkflow({
        $schema_version: 4,
        inputs: [{ kind: 'text', key: 'topic', label: 'Topic', required: true }],
        nodes: [
          { id: 'candidate', kind: 'input', inputKey: 'topic', position: { x: 20, y: 220 } },
          {
            id: 'wrapper',
            kind: 'wrapper-git',
            nodeIds: [],
            position: { x: 430, y: 170 },
            size: { width: 260, height: 210 },
          },
          {
            id: 'sink',
            kind: 'output',
            ports: [{ name: 'git_diff', bind: { nodeId: 'wrapper', portName: 'git_diff' } }],
            position: { x: 850, y: 230 },
          },
        ],
        edges: [
          {
            id: 'wrapper_to_sink',
            source: { nodeId: 'wrapper', portName: 'git_diff' },
            target: { nodeId: 'sink', portName: 'git_diff' },
          },
        ],
      }),
    )
    await suite.openEditor(page)
    await page.getByTestId('workflow-camera-overview').click()
    await expect(page.locator('.workflow-canvas')).toHaveAttribute('data-camera-mode', 'overview')
    await suite.waitForCameraSettled(page)

    const candidate = page.locator('.react-flow__node[data-id="candidate"]')
    const wrapper = page.locator('.react-flow__node[data-id="wrapper"]')
    const wrapperSurface = wrapper.locator('.canvas-node--wrapper-group')
    const edgePath = page
      .locator('.react-flow__edge[data-id="wrapper_to_sink"]')
      .locator('path.react-flow__edge-path')
    const candidateBox = await candidate.boundingBox()
    const wrapperBox = await wrapper.boundingBox()
    if (candidateBox === null || wrapperBox === null) throw new Error('drag fixture missing')
    const wrapperTransformBefore = await wrapper.evaluate((element) => element.style.transform)
    const edgePathBefore = await edgePath.getAttribute('d')

    await page.mouse.move(
      candidateBox.x + candidateBox.width / 2,
      candidateBox.y + candidateBox.height / 2,
    )
    await page.mouse.down()
    try {
      // Keep the candidate's center inside the original hit rectangle while
      // its right/bottom edges extend beyond it. Do not release: every
      // assertion below observes the live preview contract.
      await page.mouse.move(
        wrapperBox.x + wrapperBox.width - 8,
        wrapperBox.y + wrapperBox.height - 8,
        { steps: 12 },
      )
      await expect(wrapperSurface).toHaveAttribute('data-wrapper-drop-preview', 'accept')

      const previewBox = await wrapper.boundingBox()
      if (previewBox === null) throw new Error('wrapper preview missing')
      expect(previewBox.x).toBeCloseTo(wrapperBox.x, 0)
      expect(previewBox.y).toBeCloseTo(wrapperBox.y, 0)
      expect(previewBox.width).toBeGreaterThan(wrapperBox.width)
      expect(previewBox.height).toBeGreaterThan(wrapperBox.height)
      expect(await wrapper.evaluate((element) => element.style.transform)).toBe(
        wrapperTransformBefore,
      )
      expect(await wrapperSurface.getAttribute('style')).toBeNull()
      await expect.poll(() => edgePath.getAttribute('d')).not.toBe(edgePathBefore)
    } finally {
      await page.mouse.up()
    }
  })
})
