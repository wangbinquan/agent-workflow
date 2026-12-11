// RFC-634: companion spec split from `e2e/workflow-editor.spec.ts` so palette
// filtering, responsive 4-mode geometry, zoom placement, axe sweeps and delete
// CAS run in parallel with core canvas interaction tests.

import { expect } from '@playwright/test'
import { sharedBasicTest as test } from './shared-basic-fixture'
import { createWorkflowEditorSuite } from './helpers/workflowEditor'

const suite = createWorkflowEditorSuite()

test.setTimeout(60_000)

test.beforeAll(async ({ daemon }) => {
  await suite.setup(daemon)
})

test.beforeEach(async () => {
  await suite.beforeEach()
})

test.afterAll(async () => {
  await suite.teardown()
})

test.describe('RFC-054 W2-3 — workflow editor inspector, catalog & lifecycle', () => {
  test('palette filter input narrows the visible drag items', async ({ page }) => {
    await suite.openEditor(page)
    // At the canonical 1280px medium mode the palette is a Dialog.
    await page.getByTestId('workflow-canvas-add').click()
    const palette = page.getByTestId('workflow-node-picker-dialog')
    const filter = palette.locator('input[type="search"]')
    await expect(filter).toBeVisible()
    const items = palette.locator('.editor-sidebar__item')
    const totalBefore = await items.count()
    expect(totalBefore).toBeGreaterThan(0)

    // Type a string that should narrow the list. "agent" should
    // remain (palette has agent-single + agent-multi entries).
    await filter.fill('agent')
    await page.waitForTimeout(200)
    const afterAgent = await items.count()
    // At minimum the agent rows remain; at most the original count.
    expect(afterAgent).toBeGreaterThan(0)
    expect(afterAgent).toBeLessThanOrEqual(totalBefore)

    // Type a string that should match nothing.
    await filter.fill('zzz-no-such-item-1729')
    await page.waitForTimeout(200)
    await expect(items).toHaveCount(0)
  })

  test('RFC-219 large catalog reaches Wrapper and Human in one category action', async ({
    page,
  }) => {
    await suite.useLargeAgentCatalog(page, 50)
    await page.setViewportSize({ width: 1179, height: 800 })
    await suite.openEditor(page)
    const nodes = page.locator('.react-flow__node')
    const before = await nodes.count()

    await page.getByTestId('workflow-canvas-add').click()
    const palette = page.getByTestId('workflow-node-picker-dialog')
    await expect(palette).toBeVisible()
    await expect(palette.getByTestId('workflow-node-picker-category-agents')).toContainText('50')
    await expect(palette.getByTestId('workflow-node-picker-category-wrappers')).toContainText('3')
    await expect(palette.getByTestId('workflow-node-picker-category-human')).toContainText('3')

    await palette.getByTestId('workflow-node-picker-category-wrappers').click()
    await expect(palette.locator('[data-testid^="workflow-node-picker-item-agent-"]')).toHaveCount(
      0,
    )
    await expect(
      palette.locator('[data-testid^="workflow-node-picker-item-kind-wrapper-"]'),
    ).toHaveCount(3)
    await expect(palette.getByTestId('workflow-node-picker-category-panel-wrappers')).toBeVisible()

    await palette.getByTestId('workflow-node-picker-category-human').click()
    await expect(palette.locator('[data-testid^="workflow-node-picker-item-agent-"]')).toHaveCount(
      0,
    )
    const review = palette.getByTestId('workflow-node-picker-item-kind-review')
    await expect(review).toBeVisible()
    await expect(review.locator('.workflow-node-picker__type-chip')).toHaveText('Human')
    await review.click()
    await expect(nodes).toHaveCount(before + 1)

    const overflow = await page.evaluate(() => ({
      body: document.body.scrollWidth - document.body.clientWidth,
      root: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }))
    expect(overflow.body).toBeLessThanOrEqual(1)
    expect(overflow.root).toBeLessThanOrEqual(1)
  })

  test('react-flow controls panel keeps zoom controls and exposes the canonical camera action', async ({
    page,
  }) => {
    await suite.openEditor(page)
    // RFC-250 owns fit/overview in the labelled canvas toolbar so the same
    // camera transition is reachable on desktop and compact layouts. Keep
    // xyflow's unlabelled control stack limited to zoom in/out.
    await expect(page.locator('.react-flow__controls')).toBeVisible()
    const controlButtons = page.locator('.react-flow__controls button')
    await expect(controlButtons).toHaveCount(2)
    await expect(page.locator('.react-flow__controls-zoomin')).toBeVisible()
    await expect(page.locator('.react-flow__controls-zoomout')).toBeVisible()
    await expect(page.getByTestId('workflow-camera-overview')).toBeVisible()
  })

  test('editor URL reflects the current workflow id', async ({ page }) => {
    await suite.openEditor(page)
    // Sanity that the route param plumbs through — if a future
    // router refactor accidentally inlines the id, this fires.
    expect(page.url()).toContain(`/workflows/${suite.getWorkflowId()}`)
  })

  test('launch validation details switch at the 521/520 short-height boundary without resizing canvas', async ({
    page,
  }) => {
    suite.setWorkflowId(
      await suite.seedWorkflow({
        $schema_version: 4,
        inputs: [],
        nodes: [
          {
            id: 'review_1',
            kind: 'review',
            inputSource: { nodeId: '', portName: '' },
            title: '',
            description: '',
            rerunnableOnReject: [],
            rerunnableOnIterate: [],
            rollbackFilesOnReject: true,
            rollbackFilesOnIterate: false,
            position: { x: 0, y: 0 },
          },
        ],
        edges: [],
      }),
    )
    for (const height of [521, 520]) {
      await page.setViewportSize({ width: 1280, height })
      await suite.openEditor(page, 1)
      await page.getByRole('button', { name: 'Launch task', exact: true }).click()
      const summary = page.getByTestId('workflow-validation-summary')
      await expect(summary).toBeVisible()
      const before = await page.locator('.canvas-frame').boundingBox()
      if (before === null) throw new Error('canvas frame missing before validation details')

      await summary.click()
      if (height === 521) {
        await expect(page.getByTestId('workflow-validation-overlay')).toBeVisible()
        await expect(page.getByTestId('workflow-validation-dialog')).toHaveCount(0)
        await page.getByTestId('workflow-validation-overlay').locator('button').first().click()
      } else {
        const dialog = page.getByTestId('workflow-validation-dialog')
        await expect(dialog).toBeVisible()
        await expect(page.getByRole('dialog')).toHaveCount(1)
        const panel = await dialog.locator('.dialog__panel').boundingBox()
        if (panel === null) throw new Error('short-height validation panel missing')
        expect(panel.width).toBeCloseTo(1280, 0)
        expect(panel.height).toBeCloseTo(520, 0)
        await dialog.locator('.dialog__close').click()
      }

      const after = await page.locator('.canvas-frame').boundingBox()
      if (after === null) throw new Error('canvas frame missing after validation details')
      expect(after.width).toBeCloseTo(before.width, 0)
      expect(after.height).toBeCloseTo(before.height, 0)
    }
  })

  test('RFC-199 four-mode workspace preserves canvas geometry and one inspector surface', async ({
    page,
  }, testInfo) => {
    type Geometry = {
      viewport: { width: number; height: number }
      mode: string
      columns: string
      canvas: { width: number; height: number }
      paletteWidth: number | null
      inspectorWidth: number | null
      dialogWidth: number | null
      dialogCount: number
      bodyOverflow: number
      rootOverflow: number
    }

    const viewports = [
      { width: 1536, height: 900 },
      { width: 1535, height: 900 },
      { width: 1280, height: 800 },
      { width: 1180, height: 800 },
      { width: 1179, height: 800 },
      { width: 901, height: 800 },
      { width: 900, height: 800 },
      { width: 721, height: 800 },
      { width: 720, height: 800 },
      { width: 390, height: 844 },
      { width: 640, height: 400 },
    ]
    // One page, one viewport after another, as before RFC-635. RFC-635 sampled the viewports on
    // four pages of one browser context at once; on a slow Windows runner a phone-width sample
    // then came back without the inspector dialog the test had just waited for
    // (e2e-cross-os-nightly run 46995582033, shard 1/4, 2026-12-02: `dialogWidth` null, passed on
    // retry). Why the dialog was gone was not established. The four pages on one workflow are
    // what RFC-635 added here — the editor keeps the tabs of a workflow in step with one another
    // — so the test goes back to the form that had been stable. It costs about ten seconds.
    const samples: Geometry[] = []
    for (const viewport of viewports) {
      await page.setViewportSize(viewport)
      await suite.openEditor(page)
      // RFC-250 intentionally opens narrow canvases on the stable entry node
      // instead of shrinking the whole graph into an unreadable overview.
      // This case owns workspace/Inspector geometry, so interact with that
      // guaranteed-visible entry rather than an off-screen downstream node.
      const visibleEntryNode = page.locator('.react-flow__node[data-id="in_1"]')
      await expect(visibleEntryNode).toBeInViewport()
      await visibleEntryNode.click()
      const expectedMode =
        viewport.width >= 1536
          ? 'wide'
          : viewport.width >= 1180
            ? 'medium'
            : viewport.width >= 721
              ? 'compact'
              : 'phone'
      await expect(page.locator('.editor-layout')).toHaveAttribute(
        'data-workspace-mode',
        expectedMode,
      )
      if (expectedMode === 'wide' || expectedMode === 'medium') {
        await expect(page.locator('.editor-layout > .inspector')).toBeVisible()
      } else {
        await expect(page.getByTestId('workflow-editor-inspector-surface')).toBeVisible()
      }

      samples.push(
        await page.evaluate((currentViewport) => {
          const layout = document.querySelector<HTMLElement>('.editor-layout')
          const canvas = document.querySelector<HTMLElement>('.editor-layout > .canvas-frame')
          if (layout === null || canvas === null) throw new Error('editor geometry owner missing')
          const palette = layout.querySelector<HTMLElement>(':scope > .editor-sidebar')
          const inspector = layout.querySelector<HTMLElement>(':scope > .inspector')
          const dialog = document.querySelector<HTMLElement>(
            '[data-testid="workflow-editor-inspector-surface"] .dialog__panel',
          )
          const canvasBox = canvas.getBoundingClientRect()
          return {
            viewport: currentViewport,
            mode: layout.dataset.workspaceMode ?? '',
            columns: getComputedStyle(layout).gridTemplateColumns,
            canvas: { width: canvasBox.width, height: canvasBox.height },
            paletteWidth: palette?.getBoundingClientRect().width ?? null,
            inspectorWidth: inspector?.getBoundingClientRect().width ?? null,
            dialogWidth: dialog?.getBoundingClientRect().width ?? null,
            dialogCount: document.querySelectorAll('[role="dialog"]').length,
            bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
            rootOverflow:
              document.documentElement.scrollWidth - document.documentElement.clientWidth,
          }
        }, viewport),
      )
    }

    await testInfo.attach('rfc199-responsive-editor-geometry.json', {
      body: JSON.stringify(samples, null, 2),
      contentType: 'application/json',
    })

    const sample = (width: number, height: number) =>
      samples.find((entry) => entry.viewport.width === width && entry.viewport.height === height)!
    const wide = sample(1536, 900)
    expect(wide.paletteWidth).toBeCloseTo(240, 0)
    expect(wide.inspectorWidth).toBeGreaterThanOrEqual(359)
    expect(wide.inspectorWidth).toBeLessThanOrEqual(421)
    expect(wide.canvas.width).toBeGreaterThanOrEqual(519)

    for (const current of [sample(1535, 900), sample(1280, 800), sample(1180, 800)]) {
      expect(current.paletteWidth).toBeNull()
      expect(current.inspectorWidth).toBeGreaterThanOrEqual(359)
      expect(current.inspectorWidth).toBeLessThanOrEqual(421)
      expect(current.canvas.width).toBeGreaterThanOrEqual(519)
      expect(current.dialogWidth).toBeNull()
    }

    for (const current of [
      sample(1179, 800),
      sample(901, 800),
      sample(900, 800),
      sample(721, 800),
    ]) {
      expect(current.paletteWidth).toBeNull()
      expect(current.inspectorWidth).toBeNull()
      expect(current.dialogWidth).toBeGreaterThan(0)
      expect(current.dialogWidth).toBeLessThanOrEqual(420.5)
      expect(current.dialogCount).toBe(1)
    }

    for (const current of [sample(720, 800), sample(390, 844), sample(640, 400)]) {
      expect(current.paletteWidth).toBeNull()
      expect(current.inspectorWidth).toBeNull()
      expect(current.dialogWidth).toBeCloseTo(current.viewport.width, 0)
      expect(current.dialogCount).toBe(1)
    }
    expect(sample(390, 844).canvas.height).toBeGreaterThanOrEqual(560)
    expect(sample(640, 400).canvas.height).toBeGreaterThanOrEqual(240)

    for (const current of samples) {
      expect(current.bodyOverflow).toBeLessThanOrEqual(1)
      expect(current.rootOverflow).toBeLessThanOrEqual(1)
    }
  })

  test('RFC-199 B0 screen-to-flow placement survives a zoomed viewport', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    // Keep the viewport centre unoccupied so this case isolates exact
    // screen-to-flow projection. Collision/spiral displacement is locked by
    // workflow-placement.test.ts and must not be mistaken for projection drift.
    suite.setWorkflowId(
      await suite.seedWorkflow({
        $schema_version: 3,
        inputs: [
          { kind: 'text', key: 'left', label: 'Left', required: false },
          { kind: 'text', key: 'right', label: 'Right', required: false },
        ],
        nodes: [
          { id: 'left', kind: 'input', inputKey: 'left', position: { x: -1_000, y: 0 } },
          { id: 'right', kind: 'input', inputKey: 'right', position: { x: 1_000, y: 0 } },
        ],
        edges: [],
      }),
    )
    await suite.openEditor(page, 2)
    await page.locator('.react-flow__node[data-id="left"]').click()
    await expect(page.locator('.editor-layout > .inspector')).toBeVisible()
    // RFC-250 focuses an explicitly selected node, so selecting `left` to
    // mount the Inspector intentionally occupies the readable-view centre.
    // Return to the full graph before zooming so this projection test keeps
    // its original empty-centre premise instead of exercising collision
    // displacement (covered separately by workflow-placement.test.ts).
    await page.getByTestId('workflow-camera-overview').click()
    await expect(page.locator('.workflow-canvas')).toHaveAttribute('data-camera-mode', 'overview')
    await suite.waitForCameraSettled(page)

    const pane = page.locator('.react-flow__pane')
    const zoomIn = page.locator('.react-flow__controls-zoomin')
    await zoomIn.click()
    await zoomIn.click()
    await suite.waitForCameraSettled(page)
    const transform = await page
      .locator('.react-flow__viewport')
      .evaluate((element) => getComputedStyle(element).transform)
    expect(transform).not.toBe('none')

    const before = await page
      .locator('.react-flow__node')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-id')))
    const paneBox = await pane.boundingBox()
    if (paneBox === null) throw new Error('canvas pane missing')
    const paneCenter = {
      x: paneBox.x + paneBox.width / 2,
      y: paneBox.y + paneBox.height / 2,
    }
    const matrixParts = transform
      .match(/matrix\(([^)]+)\)/)?.[1]
      ?.split(',')
      .map(Number)
    if (matrixParts === undefined || matrixParts.length !== 6) {
      throw new Error(`unexpected viewport transform: ${transform}`)
    }
    const scale = matrixParts[0]!
    const flowCenter = {
      x: (paneCenter.x - paneBox.x - matrixParts[4]!) / scale,
      y: (paneCenter.y - paneBox.y - matrixParts[5]!) / scale,
    }

    await page.getByTestId('workflow-canvas-add').click()
    await page
      .getByTestId('workflow-node-picker-dialog')
      .locator('.editor-sidebar__item')
      .first()
      .click()
    await expect(page.locator('.react-flow__node')).toHaveCount(before.length + 1)
    const insertedId = await page
      .locator('.react-flow__node')
      .evaluateAll(
        (nodes, oldIds) =>
          nodes.map((node) => node.getAttribute('data-id')).find((id) => !oldIds.includes(id)) ??
          null,
        before,
      )
    if (insertedId === null) throw new Error('inserted node id missing')

    const nodeTransform = await page
      .locator(`.react-flow__node[data-id="${insertedId}"]`)
      .evaluate((element) => element.style.transform)
    const translated = nodeTransform.match(/translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/)
    if (translated === null) throw new Error(`unexpected node transform: ${nodeTransform}`)
    const actualTopLeft = { x: Number(translated[1]), y: Number(translated[2]) }
    expect(Math.abs(actualTopLeft.x - (flowCenter.x - 140))).toBeLessThanOrEqual(3)
    expect(Math.abs(actualTopLeft.y - (flowCenter.y - 90))).toBeLessThanOrEqual(3)
  })

  test('editor rails and modal handoffs have no critical/serious axe violations', async ({
    page,
  }) => {
    // Runs 10 full axe audits across 4 concurrent pages plus dark-mode reload; on hosted macOS
    // WebKit this regularly takes 38–60s+ and crossed the default 60s limit in 47070354579.
    test.setTimeout(180_000)
    const daemon = suite.getDaemon()
    const workflowId = suite.getWorkflowId()
    const context = page.context()
    const [p1536, p1280, p1179] = await Promise.all([
      context.newPage(),
      context.newPage(),
      context.newPage(),
    ])
    let dialog: ReturnType<typeof page.getByTestId>
    try {
      await Promise.all([
        (async () => {
          await p1536.setViewportSize({ width: 1536, height: 900 })
          await suite.openEditor(p1536)
          await p1536.locator('.react-flow__node[data-id="agent_1"] .canvas-node__header').click()
          await expect(p1536.locator('.editor-layout > .inspector')).toBeVisible()
          await suite.expectEditorAxeClean(p1536, '1536 editor inspector rail')
        })(),
        (async () => {
          await p1280.setViewportSize({ width: 1280, height: 800 })
          await suite.openEditor(p1280)
          await p1280.locator('.react-flow__node[data-id="agent_1"] .canvas-node__header').click()
          await expect(p1280.locator('.editor-layout > .inspector')).toBeVisible()
          await suite.expectEditorAxeClean(p1280, '1280 editor inspector rail')
        })(),
        (async () => {
          await p1179.setViewportSize({ width: 1179, height: 800 })
          await suite.openEditor(p1179)
          await p1179.getByTestId('workflow-canvas-add').click()
          await expect(p1179.getByTestId('workflow-node-picker-dialog')).toBeVisible()
          await expect(p1179.getByRole('dialog')).toHaveCount(1)
          await suite.expectEditorAxeClean(p1179, '1179 editor palette dialog')
          await p1179.getByTestId('workflow-node-picker-dialog').locator('.dialog__close').click()
        })(),
        (async () => {
          await page.setViewportSize({ width: 390, height: 844 })
          await suite.openEditor(page)
          await page.getByTestId('workflow-canvas-add').click()
          dialog = page.getByTestId('workflow-node-picker-dialog')
          await expect(dialog).toBeVisible()
          await expect(page.getByRole('dialog')).toHaveCount(1)
          await suite.expectEditorAxeClean(page, '390 editor NodePicker dialog')
          await dialog.locator('.dialog__close').click()

          // The 390px readable-focus camera keeps the entry node actionable while
          // downstream agent_1 is intentionally outside the viewport.
          const visibleEntryNode = page.locator('.react-flow__node[data-id="in_1"]')
          await expect(visibleEntryNode).toBeInViewport()
          await visibleEntryNode.click()
          dialog = page.getByTestId('workflow-editor-inspector-surface')
          await expect(dialog).toBeVisible()
          await suite.expectEditorAxeClean(page, '390 editor inspector dialog')
          await dialog.getByTestId('inspector-connect-next').click()
          dialog = page.getByRole('dialog', { name: 'Connect workflow steps' })
          await expect(dialog).toBeVisible()
          await expect(page.getByRole('dialog')).toHaveCount(1)
          await suite.expectEditorAxeClean(page, '390 editor connection dialog')
          await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()

          dialog = page.getByTestId('workflow-editor-inspector-surface')
          await expect(dialog).toBeVisible()
          await dialog.locator('.dialog__close').click()
          await page.getByTestId('workflow-more-actions').click()
          dialog = page.getByTestId('workflow-actions-dialog')
          await expect(dialog).toBeVisible()
          await expect(dialog.getByTestId('workflow-copy-action')).toBeVisible()
          await suite.expectEditorAxeClean(page, '390 editor More actions dialog')
          await dialog.getByTestId('workflow-rename-button').click()
          dialog = page.getByTestId('workflow-rename-dialog')
          await expect(dialog).toBeVisible()
          await expect(page.getByRole('dialog')).toHaveCount(1)
          await suite.expectEditorAxeClean(page, '390 editor Rename dialog')
          await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()

          await page.getByTestId('workflow-more-actions').click()
          dialog = page.getByTestId('workflow-actions-dialog')
          await dialog.getByTestId('workflow-delete-button').click()
          dialog = page.getByRole('dialog', { name: 'Delete workflow' })
          await expect(dialog).toBeVisible()
          await expect(page.getByRole('dialog')).toHaveCount(1)
          await suite.expectEditorAxeClean(page, '390 editor Delete dialog')
          await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
          await expect(page.getByTestId('workflow-more-actions')).toBeFocused()
        })(),
      ])
    } finally {
      await Promise.all([p1536.close(), p1280.close(), p1179.close()])
    }

    // One dark representative catches token/contrast regressions too.
    const dark = await fetch(`${daemon.baseUrl}/api/config`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${daemon.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ theme: 'dark' }),
    })
    expect(dark.ok).toBe(true)
    try {
      await page.reload()
      await expect(page.locator('.workflow-canvas')).toBeVisible()
      await page.getByTestId('workflow-more-actions').click()
      dialog = page.getByTestId('workflow-actions-dialog')
      await suite.expectEditorAxeClean(page, '390 dark editor More actions dialog')
      const copyResponsePromise = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          new URL(response.url()).pathname === `/api/workflows/${workflowId}/copy`,
      )
      const copyAction = dialog.getByTestId('workflow-copy-action')
      await copyAction.focus()
      await page.keyboard.press('Enter')
      const copyResponse = await copyResponsePromise
      expect(copyResponse.status()).toBe(201)
      const copied = (await copyResponse.json()) as {
        id: string
        name: string
        description: string
        version: number
        visibility: string
      }
      expect(copied).toMatchObject({
        description: 'W2-3 fixture',
        version: 1,
        visibility: 'private',
      })
      expect(copied.name.endsWith('-copy')).toBe(true)
      await expect(page).toHaveURL(`${daemon.baseUrl}/workflows/${copied.id}`)
      await expect(page.getByRole('heading', { name: copied.name, exact: true })).toBeVisible()
    } finally {
      const light = await fetch(`${daemon.baseUrl}/api/config`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ theme: 'light' }),
      })
      expect(light.ok).toBe(true)
    }
  })

  // ⚠️ RFC-319 T31 —— 删除确认、版本 CAS 与真删
  test('RFC-319: deleting a workflow needs the typed name, refuses a stale version, and really removes the row', async ({
    page,
  }) => {
    const daemon = suite.getDaemon()
    const workflowId = suite.getWorkflowId()
    const detail = await fetch(`${daemon.baseUrl}/api/workflows/${workflowId}`, {
      headers: { Authorization: `Bearer ${daemon.token}` },
    })
    expect(detail.ok).toBe(true)
    const {
      name,
      version: seededVersion,
      definition,
    } = (await detail.json()) as {
      name: string
      version: number
      definition: Record<string, unknown>
    }

    await suite.openEditor(page)

    const openDeleteDialog = async () => {
      await page.getByTestId('workflow-more-actions').click()
      const actions = page.getByTestId('workflow-actions-dialog')
      await expect(actions).toBeVisible()
      await actions.getByTestId('workflow-delete-button').click()
      const dialog = page.getByRole('dialog', { name: 'Delete workflow' })
      await expect(dialog).toBeVisible()
      return dialog
    }

    // ① 逐字二次确认
    let dialog = await openDeleteDialog()
    const confirmButton = () => dialog.getByRole('button', { name: 'Delete', exact: true })
    await expect(confirmButton(), '还没输名字就能点删除 ⇒ 防误删护栏没接上').toBeDisabled()
    await dialog.getByTestId('confirm-input').fill(`${name}-not-quite`)
    await expect(confirmButton(), '名字不匹配也放行 ⇒ 逐字确认形同虚设').toBeDisabled()

    // ② 版本 CAS —— 在 **API 层**断言，不走 UI。
    const bumped = await fetch(`${daemon.baseUrl}/api/workflows/${workflowId}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${daemon.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        expectedVersion: seededVersion,
        clientMutationId: '01HZZZZZZZZZZZZZZZZZZZZZZZ',
        snapshot: { name, description: 'bumped by another writer', definition },
      }),
    })
    expect(bumped.ok).toBe(true)
    expect(
      ((await bumped.json()) as { revision: { version: number } }).revision.version,
    ).toBeGreaterThan(seededVersion)

    const staleDelete = await fetch(`${daemon.baseUrl}/api/workflows/${workflowId}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${daemon.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        expectedVersion: seededVersion,
        clientMutationId: '01HZZZZZZZZZZZZZZZZZZZZZZY',
        confirm: name,
      }),
    })
    expect(
      staleDelete.status,
      '带过期 expectedVersion 的删除竟然通过了 ⇒ 删除没有版本护栏，' +
        '两个标签页可以互相删掉对方没看见的那一版',
    ).toBe(409)
    const survived = await fetch(`${daemon.baseUrl}/api/workflows/${workflowId}`, {
      headers: { Authorization: `Bearer ${daemon.token}` },
    })
    expect(survived.status, '被拒绝的删除仍然把资源删掉了').toBe(200)

    // ③ 拿到新版本后重新确认 → 真删
    await page.reload()
    await expect(page.locator('.workflow-canvas')).toBeVisible()
    dialog = await openDeleteDialog()
    await dialog.getByTestId('confirm-input').fill(name)
    await confirmButton().click()

    // 成功路径导航回列表，且卡片消失。
    await expect(page).toHaveURL(/\/workflows(\?.*)?$/)
    await expect(page.getByRole('link', { name, exact: true })).toHaveCount(0)

    // 真的删了，不是只清了前端缓存。
    const gone = await fetch(`${daemon.baseUrl}/api/workflows/${workflowId}`, {
      headers: { Authorization: `Bearer ${daemon.token}` },
    })
    expect(gone.status, '前端跳走了但资源还在 ⇒ 删除只改了缓存').toBe(404)
  })
})
