// RFC-191 (T2/T3/T5) — ResourceGalleryPage shell + /workflows card assembly.
//
// Locks:
//   1. Shell: notice slot renders BEFORE the grid (import feedback must not
//      sink below the cards — Codex 设计门 P2-9); search box only when the
//      list has items (empty state stays byte-identical → zero visual-baseline
//      churn); filtered-to-nothing shows the compact no-matches state, NOT the
//      list-empty state.
//   2. Cards: whole-card stretched link + separate「启动」link (sibling <a>s,
//      never nested), description fallback, meta chips; owner/access badges
//      have their own row so the resource title cannot squeeze them away.
//   3. /workflows assembly: vN + node-count chips from the definition the
//      list API already returns; launch deep-links the wizard preselected.
//   4. Source locks (gallery-callsite): both gallery pages compose
//      ResourceGalleryPage and dropped their data-table (the RFC-035 guard
//      family — a page silently regressing to a bespoke table must go red).
//   5. TextInput extension compat: new type/aria-label/className props pass
//      through; default markup for existing callers stays byte-identical.

import { readFileSync } from 'node:fs'
import path, { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
} from '@tanstack/react-router'
import type { Workflow } from '@agent-workflow/shared'
import { setBaseUrl, setToken } from '../src/stores/auth'
import { fullAccessActorResponse, seedFullAccessActor } from './unexpectedNetwork'
import { TextInput } from '../src/components/Form'
import {
  ResourceGalleryPage,
  type WorkflowGalleryCardItem,
  type WorkgroupGalleryCardItem,
} from '../src/components/gallery/ResourceGalleryPage'
import { enUS } from '../src/i18n/en-US'
import '../src/i18n'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const FRONTEND_SRC = resolve(TEST_DIR, '..', 'src')

function readSrc(rel: string): string {
  return readFileSync(resolve(FRONTEND_SRC, rel), 'utf-8')
}

beforeEach(() => {
  setBaseUrl('http://daemon.test')
  setToken('tok')
})

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

function wf(
  name: string,
  overrides: Partial<Workflow & { nodeCount: number }> = {},
): Workflow & { nodeCount: number } {
  return {
    id: `wf_${name}`,
    name,
    description: '',
    definition: { $schema_version: 1, inputs: [], nodes: [], edges: [] },
    // RFC-311 (C2): the list wire carries a server-computed nodeCount; the
    // gallery reads it instead of definition.nodes.length.
    nodeCount: 0,
    version: 1,
    schemaVersion: 1,
    createdAt: 1,
    updatedAt: 1_720_000_000_000,
    ownerUserId: null,
    visibility: 'public',
    ...overrides,
  }
}

function installFetch(workflows: Workflow[]): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (req: RequestInfo | URL) => {
    const url = req.toString()
    const json = (payload: unknown) =>
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    if (new URL(url).pathname === '/api/auth/me') return fullAccessActorResponse()
    if (url.includes('/api/users/lookup')) return json([])
    if (url.endsWith('/api/workflows')) return json(workflows)
    return json({})
  })
}

/** Mount a component tree with the three routes the gallery links against. */
function renderWithRouter(component: () => React.ReactElement, initialEntry: string) {
  const rootRoute = createRootRoute({ component: () => <Outlet /> })
  const pageRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: initialEntry,
    component,
  })
  const editorStub = createRoute({
    getParentRoute: () => rootRoute,
    path: '/workflows/$id',
    component: () => <div data-testid="editor-stub" />,
  })
  const wizardStub = createRoute({
    getParentRoute: () => rootRoute,
    path: '/tasks/new',
    component: () => <div data-testid="wizard-stub" />,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([pageRoute, editorStub, wizardStub]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  })
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  seedFullAccessActor(qc)
  render(
    <QueryClientProvider client={qc}>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <RouterProvider router={router as any} />
    </QueryClientProvider>,
  )
  return { router, qc }
}

function item(overrides: Partial<WorkflowGalleryCardItem> = {}): WorkflowGalleryCardItem {
  return {
    key: 'k1',
    kind: 'workflow',
    title: 'alpha-flow',
    subtitle: 'does alpha things',
    subtitleFallback: '(no description)',
    updatedAt: Date.now() - 5 * 60_000,
    to: '/workflows/$id',
    params: { id: 'wf_alpha' },
    launch: { kind: 'workflow', workflow: 'wf_alpha' },
    testid: 'card-alpha',
    ...overrides,
  }
}

function workgroupItem(
  overrides: Partial<WorkgroupGalleryCardItem> = {},
): WorkgroupGalleryCardItem {
  return {
    key: 'wg1',
    kind: 'workgroup',
    title: 'review-squad',
    subtitle: 'reviews changes',
    subtitleFallback: '(no description)',
    updatedAt: Date.now() - 5 * 60_000,
    to: '/workgroups/$id',
    params: { id: 'wg1' },
    testid: 'card-squad',
    ...overrides,
  }
}

describe('ResourceGalleryPage shell', () => {
  test('PageHeader, notice, and grid retain semantic DOM order; search only renders with items', async () => {
    renderWithRouter(
      () => (
        <ResourceGalleryPage
          title="Things"
          headerActions={<button type="button">new</button>}
          notice={<div data-testid="notice">imported!</div>}
          items={[item()]}
          isLoading={false}
          error={null}
          searchPlaceholder="Search…"
          emptyListText="No things yet."
          emptyTestid="things-empty"
        />
      ),
      '/gallery',
    )
    const notice = await screen.findByTestId('notice')
    const grid = screen.getByTestId('gallery-grid')
    const header = screen.getByRole('banner')
    expect(header.className).toBe('page__header page__header--row')
    expect(screen.getByRole('heading', { level: 1, name: 'Things' }).className).toBe('page__title')
    expect(header.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // DOM order: notice strictly precedes the grid (P2-9).
    expect(notice.compareDocumentPosition(grid) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByTestId('gallery-search')).toBeTruthy()
    expect(screen.getByTestId('gallery-count').textContent).toBe('1 item')
  })

  test('empty list: EmptyState with the page testid, NO search box (baseline parity)', async () => {
    renderWithRouter(
      () => (
        <ResourceGalleryPage
          title="Things"
          headerActions={null}
          items={[]}
          isLoading={false}
          error={null}
          searchPlaceholder="Search…"
          emptyListText="No things yet."
          emptyTestid="things-empty"
        />
      ),
      '/gallery',
    )
    await screen.findByTestId('things-empty')
    expect(screen.queryByTestId('gallery-search')).toBeNull()
    expect(screen.queryByTestId('gallery-grid')).toBeNull()
  })

  test('genuine empty list moves its single create entry into EmptyState', async () => {
    const primaryAction = (
      <button type="button" className="btn btn--primary" data-testid="new-thing">
        New thing
      </button>
    )
    renderWithRouter(
      () => (
        <ResourceGalleryPage
          title="Things"
          headerActions={
            <>
              <button type="button">Import</button>
              {primaryAction}
            </>
          }
          emptyAction={primaryAction}
          emptyDescription="Create the first thing when you are ready."
          emptyIcon={<svg data-testid="things-empty-icon" />}
          items={[]}
          isLoading={false}
          error={null}
          searchPlaceholder="Search…"
          emptyListText="No things yet."
          emptyTestid="things-empty"
        />
      ),
      '/gallery',
    )

    const empty = await screen.findByTestId('things-empty')
    expect(screen.getAllByTestId('new-thing')).toHaveLength(1)
    expect(within(empty).getByTestId('new-thing')).toBeTruthy()
    expect(within(screen.getByRole('banner')).queryByTestId('new-thing')).toBeNull()
    expect(within(screen.getByRole('banner')).queryByRole('button', { name: 'Import' })).toBeNull()
    expect(empty.textContent).toContain('Create the first thing when you are ready.')
    expect(screen.getByTestId('things-empty-icon')).toBeTruthy()
  })

  test('legacy empty callers without emptyAction keep their header actions', async () => {
    renderWithRouter(
      () => (
        <ResourceGalleryPage
          title="Things"
          headerActions={<button type="button">Legacy new</button>}
          items={[]}
          isLoading={false}
          error={null}
          searchPlaceholder="Search…"
          emptyListText="No things yet."
          emptyTestid="things-empty"
        />
      ),
      '/gallery',
    )
    await screen.findByTestId('things-empty')
    expect(
      within(screen.getByRole('banner')).getByRole('button', { name: 'Legacy new' }),
    ).toBeTruthy()
  })

  test('error retry coexists with stale cards and preserves banner-before-grid order', async () => {
    const onRetry = vi.fn()
    renderWithRouter(
      () => (
        <ResourceGalleryPage
          title="Things"
          headerActions={null}
          items={[item()]}
          isLoading={false}
          error={new Error('stale request failed')}
          onRetry={onRetry}
          searchPlaceholder="Search…"
          emptyListText="No things yet."
          emptyTestid="things-empty"
        />
      ),
      '/gallery',
    )
    const card = await screen.findByTestId('card-alpha')
    const alert = screen.getByRole('alert')
    expect(alert.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('card-alpha')).toBeTruthy()
  })

  test('search filters by title OR subtitle; no hit → compact no-matches (not list-empty)', async () => {
    renderWithRouter(
      () => (
        <ResourceGalleryPage
          title="Things"
          headerActions={null}
          items={[
            item(),
            item({ key: 'k2', title: 'beta-flow', subtitle: 'audits stuff', testid: 'card-beta' }),
          ]}
          isLoading={false}
          error={null}
          searchPlaceholder="Search…"
          emptyListText="No things yet."
          emptyTestid="things-empty"
        />
      ),
      '/gallery',
    )
    await screen.findByTestId('card-alpha')
    // Subtitle match keeps beta, drops alpha.
    fireEvent.change(screen.getByTestId('gallery-search'), { target: { value: 'audits' } })
    expect(screen.queryByTestId('card-alpha')).toBeNull()
    expect(screen.getByTestId('card-beta')).toBeTruthy()
    expect(screen.getByTestId('gallery-count').textContent).toBe('1 item')
    // No hits → compact no-matches; the list-empty state must NOT appear.
    fireEvent.change(screen.getByTestId('gallery-search'), { target: { value: 'zzz' } })
    expect(screen.getByTestId('gallery-no-matches')).toBeTruthy()
    expect(screen.getByTestId('gallery-count').textContent).toBe('0 items')
    expect(screen.queryByTestId('things-empty')).toBeNull()
  })

  test('no-match state owns only clear-search; clearing restores cards and search focus', async () => {
    const onClearSearch = vi.fn()
    renderWithRouter(
      () => (
        <ResourceGalleryPage
          title="Things"
          headerActions={<button type="button">New thing</button>}
          items={[item()]}
          isLoading={false}
          error={null}
          onClearSearch={onClearSearch}
          clearSearchLabel="Clear search"
          searchPlaceholder="Search…"
          emptyListText="No things yet."
          emptyTestid="things-empty"
        />
      ),
      '/gallery',
    )
    await screen.findByTestId('card-alpha')
    const search = screen.getByTestId('gallery-search') as HTMLInputElement
    fireEvent.change(search, { target: { value: 'zzz' } })
    const noMatches = screen.getByTestId('gallery-no-matches')
    expect(within(noMatches).getAllByRole('button')).toHaveLength(1)
    fireEvent.click(within(noMatches).getByRole('button', { name: 'Clear search' }))
    expect(onClearSearch).toHaveBeenCalledTimes(1)
    expect(search.value).toBe('')
    expect(document.activeElement).toBe(search)
    expect(screen.getByTestId('card-alpha')).toBeTruthy()
    expect(screen.queryByTestId('gallery-no-matches')).toBeNull()
  })

  test('card: stretched link and launch are SIBLING <a>s (never nested); fallback desc is italicized', async () => {
    renderWithRouter(
      () => (
        <ResourceGalleryPage
          title="Things"
          headerActions={null}
          items={[item({ subtitle: undefined })]}
          isLoading={false}
          error={null}
          searchPlaceholder="Search…"
          emptyListText="No things yet."
          emptyTestid="things-empty"
        />
      ),
      '/gallery',
    )
    const card = await screen.findByTestId('card-alpha')
    expect(card.classList.contains('gallery-card--workflow')).toBe(true)
    expect(card.querySelector('[data-icon="workflow"]')).not.toBeNull()
    expect(card.textContent).toContain('Workflow')
    expect(card.textContent).toContain('Last updated')
    const cardLink = card.querySelector('a.gallery-card__stretch')
    expect(cardLink?.getAttribute('href')).toBe('/workflows/wf_alpha')
    expect(cardLink?.querySelector('a')).toBeNull() // no nested anchors
    const describedBy = cardLink?.getAttribute('aria-describedby')?.split(' ') ?? []
    expect(describedBy).toHaveLength(2)
    expect(describedBy.every((id) => card.querySelector(`[id="${id}"]`) !== null)).toBe(true)
    const absoluteTime = card.querySelector('.gallery-card__when time')?.getAttribute('title') ?? ''
    expect(cardLink?.getAttribute('title')).toContain('(no description)')
    expect(cardLink?.getAttribute('title')).toContain(absoluteTime)
    const launch = screen.getByTestId('card-alpha-launch')
    expect(launch.getAttribute('aria-label')).toBe('Launch alpha-flow')
    expect(launch.getAttribute('href')).toContain('/tasks/new')
    expect(launch.getAttribute('href')).toContain('kind=workflow')
    expect(launch.getAttribute('href')).toContain('workflow=wf_alpha')
    expect(launch.closest('a.gallery-card__stretch')).toBeNull() // sibling, not child
    expect(card.querySelector('.gallery-card__desc--empty')?.textContent).toBe('(no description)')
    // Relative time renders as a <time> with the absolute tooltip.
    expect(card.querySelector('.gallery-card__when time')).not.toBeNull()
  })

  test('workgroup card uses its resource identity and explains an unavailable launch action', async () => {
    renderWithRouter(
      () => (
        <ResourceGalleryPage
          title="Things"
          headerActions={null}
          items={[
            workgroupItem({
              launch: undefined,
              actionHint: 'Add an agent to launch',
            }),
          ]}
          isLoading={false}
          error={null}
          searchPlaceholder="Search…"
          emptyListText="No things yet."
          emptyTestid="things-empty"
        />
      ),
      '/gallery',
    )
    const card = await screen.findByTestId('card-squad')
    expect(card.classList.contains('gallery-card--workgroup')).toBe(true)
    expect(card.querySelector('[data-icon="workgroup"]')).not.toBeNull()
    expect(card.textContent).toContain('Workgroup')
    expect(card.textContent).toContain('Add an agent to launch')
    expect(screen.queryByTestId('card-squad-launch')).toBeNull()
  })

  // Regression: owner used to share `.gallery-card__title` with the resource
  // name, so even ordinary display names collapsed to an ellipsis on 320px
  // cards. Keep access metadata on its own row and wrap pathological names.
  test('owner/access badges have an independent row and do not ellipsize the owner', async () => {
    renderWithRouter(
      () => (
        <ResourceGalleryPage
          title="Things"
          headerActions={null}
          items={[
            item({
              title: 'a-resource-name-that-needs-the-title-width',
              badges: (
                <>
                  <span className="chip chip--tight">Private</span>
                  <span className="muted data-table__owner">
                    owner-with-a-long-display-name-that-must-remain-visible
                  </span>
                </>
              ),
            }),
          ]}
          isLoading={false}
          error={null}
          searchPlaceholder="Search…"
          emptyListText="No things yet."
          emptyTestid="things-empty"
        />
      ),
      '/gallery',
    )

    const card = await screen.findByTestId('card-alpha')
    const identity = card.querySelector('.gallery-card__identity')
    const title = card.querySelector('.gallery-card__title')
    const badges = card.querySelector('.gallery-card__badges')
    expect(identity?.children).toHaveLength(3)
    expect(identity?.lastElementChild).toBe(badges)
    expect(title?.contains(badges)).toBe(false)

    const css = readSrc('styles.css')
    const ownerRule =
      css.match(/\.gallery-card__badges \.data-table__owner\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(ownerRule).toMatch(/white-space:\s*normal/)
    expect(ownerRule).toMatch(/overflow-wrap:\s*anywhere/)
    expect(ownerRule).not.toContain('text-overflow: ellipsis')
  })

  test('card CSS keeps the full-card link continuous and keyboard/motion friendly', () => {
    const css = readSrc('styles.css')
    const descRule = css.match(/\.gallery-card__desc\s*\{([^}]*)\}/)?.[1] ?? ''
    const whenRule = css.match(/\.gallery-card__when\s*\{([^}]*)\}/)?.[1] ?? ''
    const emptyDescRule = css.match(/\.gallery-card__desc--empty\s*\{([^}]*)\}/)?.[1] ?? ''
    const actionHintRule = css.match(/\.gallery-card__action-hint\s*\{([^}]*)\}/)?.[1] ?? ''
    const badgeChipRule = css.match(/\.gallery-card__badges\s*>\s*\.chip\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(descRule).not.toContain('z-index')
    expect(whenRule).not.toContain('z-index')
    expect(emptyDescRule).toContain('color: var(--muted)')
    expect(actionHintRule).toContain('color: var(--text)')
    expect(badgeChipRule).toMatch(/white-space:\s*nowrap/)
    expect(badgeChipRule).toMatch(/flex-shrink:\s*0/)
    expect(css).toContain('.gallery-card__stretch:focus-visible::after')
    expect(css).toContain('@media (forced-colors: active)')
    expect(css).toContain('minmax(min(100%, 320px), 1fr)')
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.gallery-card\.card--interactive:hover/,
    )
  })
})

describe('/workflows gallery assembly (T3)', () => {
  test('genuine empty list exposes one create CTA and keeps package import inside that flow', async () => {
    installFetch([])
    const list = await import('../src/routes/workflows')
    renderWithRouter(list.Route.options.component as () => React.ReactElement, '/workflows')

    const empty = await screen.findByTestId('workflows-empty')
    expect(empty.textContent).toContain(enUS.workflows.emptyDescription)
    expect(screen.getAllByTestId('workflow-new-button')).toHaveLength(1)
    expect(within(empty).getByTestId('workflow-new-button')).toBeTruthy()
    const header = screen.getByRole('banner')
    expect(within(header).queryByTestId('workflow-new-button')).toBeNull()
    // A missing/deleted workflow must not strand comparisons already assigned for review.
    expect(screen.getAllByTestId('evaluation-entry')).toHaveLength(1)
    expect(within(header).queryByTestId('evaluation-entry')).toBeNull()
    expect(header.querySelector('.page__actions')).toBeNull()
    expect(screen.getByTestId('evaluation-entry').textContent).toBe(
      enUS.workflows.evaluationHistory,
    )
    expect(within(empty).queryByTestId('evaluation-entry')).toBeNull()
    expect(within(header).queryByTestId('import-package-entry')).toBeNull()
    expect(
      within(empty).getByTestId('workflow-new-button').classList.contains('btn--primary'),
    ).toBe(true)
    expect(empty.querySelector('[data-icon="workflow"]')).not.toBeNull()
    fireEvent.click(within(empty).getByTestId('workflow-new-button'))
    fireEvent.change(await screen.findByTestId('workflow-create-name'), {
      target: { value: 'Keep this workflow draft' },
    })
    fireEvent.click(await screen.findByTestId('workflow-create-package'))
    expect(screen.queryByTestId('workflow-create-dialog')).toBeNull()
    expect(await screen.findByTestId('package-import-file')).toBeTruthy()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)

    const packageDialog = screen.getByRole('dialog', { name: enUS.resourcePackage.importTitle })
    fireEvent.click(
      within(packageDialog).getAllByRole('button', { name: enUS.common.close }).at(-1)!,
    )
    expect(await screen.findByTestId('workflow-create-dialog')).toBeTruthy()
    expect((screen.getByTestId('workflow-create-name') as HTMLInputElement).value).toBe(
      'Keep this workflow draft',
    )
  })

  test('cards carry vN + node-count chips, launch deep-link, and desc fallback', async () => {
    installFetch([
      wf('code-audit', {
        description: 'audit pipeline',
        version: 7,
        nodeCount: 1,
        updatedAt: Date.now() - 3_600_000,
      }),
      wf('docs-sync', { updatedAt: Date.now() - 7_200_000 }),
    ])
    const list = await import('../src/routes/workflows')
    renderWithRouter(list.Route.options.component as () => React.ReactElement, '/workflows')

    const audit = await screen.findByTestId('workflow-card-code-audit')
    expect(audit.textContent).toContain('v7')
    expect(audit.textContent).toContain('1 node')
    expect(audit.textContent).not.toContain('1 nodes')
    expect(audit.textContent).toContain('audit pipeline')
    const launch = screen.getByTestId('workflow-card-code-audit-launch')
    expect(launch.getAttribute('href')).toContain('kind=workflow')
    expect(launch.getAttribute('href')).toContain('workflow=wf_code-audit')

    const docs = screen.getByTestId('workflow-card-docs-sync')
    expect(docs.textContent).toContain(enUS.workflows.noDescription)
    expect(docs.textContent).toContain('0 nodes')
    // Freshest first (updatedAt desc): code-audit precedes docs-sync.
    expect(audit.compareDocumentPosition(docs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // Visible facts participate in search too (not just name/description).
    fireEvent.change(screen.getByTestId('gallery-search'), { target: { value: 'v7' } })
    expect(screen.getByTestId('workflow-card-code-audit')).toBeTruthy()
    expect(screen.queryByTestId('workflow-card-docs-sync')).toBeNull()

    // With data (including a no-match filter), creation lives in the header;
    // the compact state owns only clear-search.
    fireEvent.change(screen.getByTestId('gallery-search'), { target: { value: 'zzz' } })
    const noMatches = screen.getByTestId('gallery-no-matches')
    expect(within(screen.getByRole('banner')).getByTestId('workflow-new-button')).toBeTruthy()
    expect(within(noMatches).queryByTestId('workflow-new-button')).toBeNull()
    expect(within(noMatches).getAllByRole('button')).toHaveLength(1)
    fireEvent.click(within(noMatches).getByRole('button', { name: enUS.common.clearSearch }))
    expect(screen.getByTestId('workflow-card-code-audit')).toBeTruthy()
    expect(screen.getByTestId('workflow-card-docs-sync')).toBeTruthy()
  })

  test('background refetch failure keeps stale cards and route retry refetches the collection', async () => {
    let workflowRequests = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (req: RequestInfo | URL) => {
      const url = req.toString()
      const json = (payload: unknown, status = 200) =>
        new Response(JSON.stringify(payload), {
          status,
          headers: { 'content-type': 'application/json' },
        })
      if (new URL(url).pathname === '/api/auth/me') return fullAccessActorResponse()
      if (url.includes('/api/users/lookup')) return json([])
      if (url.endsWith('/api/workflows')) {
        workflowRequests += 1
        if (workflowRequests === 2) {
          return json({ ok: false, code: 'workflow-list-stale', message: 'refresh failed' }, 503)
        }
        return json([wf('stale-card')])
      }
      return json({})
    })
    const list = await import('../src/routes/workflows')
    const { qc } = renderWithRouter(
      list.Route.options.component as () => React.ReactElement,
      '/workflows',
    )
    await screen.findByTestId('workflow-card-stale-card')

    await qc.invalidateQueries({ queryKey: ['workflows'] })
    const alert = await screen.findByRole('alert')
    expect(screen.getByTestId('workflow-card-stale-card')).toBeTruthy()
    fireEvent.click(within(alert).getByRole('button', { name: enUS.common.retry }))

    await waitFor(() => expect(workflowRequests).toBe(3))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByTestId('workflow-card-stale-card')).toBeTruthy()
  })

  test('no delete affordance on the list (delete lives in the editor header)', async () => {
    installFetch([wf('solo')])
    const list = await import('../src/routes/workflows')
    renderWithRouter(list.Route.options.component as () => React.ReactElement, '/workflows')
    await screen.findByTestId('workflow-card-solo')
    expect(screen.queryByText(enUS.common.delete)).toBeNull()
  })
})

describe('gallery callsite locks (T5)', () => {
  test('both gallery pages compose ResourceGalleryPage and dropped the data-table', () => {
    for (const [rel, queryKey] of [
      ['routes/workflows.tsx', 'workflows'],
      ['routes/workgroups.tsx', 'workgroups'],
    ] as const) {
      const body = readSrc(rel)
      expect(body, `${rel} composes the gallery shell`).toContain('ResourceGalleryPage')
      expect(body, `${rel} must not regress to a data-table`).not.toContain(
        'className="data-table"',
      )
      expect(body, `${rel} wires retry`).toContain(
        `onRetry={() => void qc.invalidateQueries({ queryKey: ['${queryKey}'] })}`,
      )
      expect(body, `${rel} wires the only no-match action`).toContain(
        "clearSearchLabel={t('common.clearSearch')}",
      )
      expect(body, `${rel} moves its primary CTA into genuine empty`).toContain(
        'emptyAction={canCreate ? createAction : undefined}',
      )
    }
  })
})

describe('TextInput extension compat (T2)', () => {
  test('default markup stays byte-identical for existing callers', () => {
    render(<TextInput value="v" onChange={() => {}} data-testid="ti-default" />)
    const el = screen.getByTestId('ti-default')
    expect(el.className).toBe('form-input')
    expect(el.getAttribute('type')).toBe('text')
    expect(el.getAttribute('aria-label')).toBeNull()
  })

  test('type/aria-label/className pass through (gallery search face)', () => {
    render(
      <TextInput
        value=""
        onChange={() => {}}
        type="search"
        aria-label="Search…"
        className="gallery__search"
        data-testid="ti-search"
      />,
    )
    const el = screen.getByTestId('ti-search')
    expect(el.className).toBe('form-input gallery__search')
    expect(el.getAttribute('type')).toBe('search')
    expect(el.getAttribute('aria-label')).toBe('Search…')
  })
})
