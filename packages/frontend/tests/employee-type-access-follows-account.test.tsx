// The three lists of a digital employee type (employees, job templates, tools) say on every card what the account may
// do with it. While the page stays open they follow the grants and the account, because they are read again when
// something may have changed (`ACCESS_VERDICT_QUERY_KEYS` in src/lib/query-keys.ts; the pages with one resource:
// resource-access-follows-account.test.tsx). That goes by the names of the queries: read under another name, a list
// would silently stop following.

import { QueryClientProvider } from '@tanstack/react-query'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { useAuthoritySync } from '../src/hooks/useAuthoritySync'
import i18n from '../src/i18n'
import { appQueryClient } from '../src/lib/query-client'
import { Route as TypeRoute } from '../src/routes/digital-employees.$typeRef'
import { setBaseUrl, setToken } from '../src/stores/auth'
import { accountWith } from './helpers/accountAnswer'
import { installMockWebSocket, type InstalledMockWebSocket } from './helpers/mockWebSocket'

const text = (value: string) => ({ 'zh-CN': value, 'en-US': value })
const TYPE = {
  schemaVersion: 1,
  typeRef: { typeId: 'dev', revision: 1 },
  displayName: text('Developer'),
  description: text('Develops'),
  workScopeAuthoring: {
    schemaVersion: 1,
    label: text('Scope'),
    description: text('Scope'),
    variants: [{ kind: 'task', label: text('Task'), description: text('Task'), fields: [] }],
  },
  workIntakeAuthoring: {
    targetFields: [],
    acceptedKinds: [],
    kindRequirements: [],
    executionOptions: [],
  },
  authoringManifest: {
    schemaVersion: 1,
    lifecycleRegions: [
      {
        regionId: 'region',
        label: text('Region'),
        description: text('Region'),
        order: 0,
        responsibilityLanes: [
          {
            laneId: 'main',
            label: text('Main'),
            description: text('Main'),
            order: 0,
            kind: 'spine',
            optional: false,
          },
        ],
      },
    ],
    workIngresses: [],
    workItems: [
      {
        workItemRef: 'implement',
        regionId: 'region',
        responsibilityLaneId: 'main',
        order: 0,
        label: text('Implement'),
        description: text('Implement'),
        workContractRef: { contractId: 'implement', version: 1 },
        materialSummary: text('Input'),
        completionStandard: text('Done'),
        nodeKind: 'business-tool',
        collaborationContractId: null,
        orderedDispatchAuthoring: null,
        humanReview: null,
        toolRoleGroups: [
          {
            roleRef: 'implementer',
            label: text('Implementer'),
            description: text('Implementer'),
            order: 0,
            workContractRef: { contractId: 'implement', version: 1 },
            bindingSlots: [],
          },
        ],
        nextWorkItemRefs: [],
      },
    ],
  },
  workContracts: [],
  contextTypes: [],
  eventTypes: [],
  reactionRules: [],
  invocationContracts: [],
}

let mayEdit: boolean
let sockets: InstalledMockWebSocket
const owned = () => ({
  ownerUserId: 'somebody-else',
  visibility: 'private',
  access: mayEdit ? 'write' : 'read',
})
const employee = () => ({
  id: 'employee-1',
  name: 'One employee',
  ...owned(),
  configuration: {
    displayName: 'One employee',
    jobTemplateRef: { id: 'job-1', revision: 1 },
    workScope: { kind: 'task' },
    toolOverrides: [],
    adapterOverrides: [],
    collaborationOverrides: [],
  },
  definition: { workScopeSummary: 'Everything' },
  inheritedAdapterBindings: [],
})
const jobTemplate = () => ({
  id: 'job-1',
  name: 'One template',
  ...owned(),
  publishedRevision: 1,
  draft: { description: 'A template' },
  content: {},
})
const tool = () => ({
  id: 'tool-1',
  ...owned(),
  origin: 'custom',
  selection: 'manual',
  editable: true,
  state: 'published',
  publishedRevision: 1,
  validationReceipt: { status: 'valid' },
  content: {
    displayName: 'One tool',
    description: 'A tool',
    roleRef: 'implementer',
    implementation: { kind: 'agent' },
  },
})

const LISTS = [
  ['employees', '?view=employees', 'One employee'],
  ['job templates', '?view=jobs', 'One template'],
  ['tools', '?view=toolbox&workItem=implement', 'One tool'],
] as const

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })

function Shell() {
  useAuthoritySync()
  return <Outlet />
}

async function openPage(search: string, card: string): Promise<void> {
  const root = createRootRoute({ component: Shell })
  const page = createRoute({
    getParentRoute: () => root,
    path: '/digital-employees/$typeRef',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    validateSearch: TypeRoute.options.validateSearch as any,
    component: TypeRoute.options.component,
  })
  const others = ['/tasks/new', '/observability'].map((path) =>
    createRoute({ getParentRoute: () => root, path, component: () => null }),
  )
  const router = createRouter({
    routeTree: root.addChildren([page, ...others]),
    history: createMemoryHistory({ initialEntries: [`/digital-employees/dev${search}`] }),
  })
  render(
    <QueryClientProvider client={appQueryClient}>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <RouterProvider router={router as any} />
    </QueryClientProvider>,
  )
  expect(await screen.findByText(card)).toBeTruthy()
}

const edits = () => screen.queryByRole('button', { name: 'Edit' }) !== null
const onlyReads = () => screen.queryByText('Read-only access') !== null

beforeEach(async () => {
  setBaseUrl('http://employee-type.test')
  setToken('tok-employee-type')
  appQueryClient.clear()
  await i18n.changeLanguage('en-US')
  sockets = installMockWebSocket({ autoOpen: true })
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const { pathname } = new URL(input.toString())
    if (pathname === '/api/auth/me') {
      return json(accountWith(['digital-employees:read', 'digital-employees:update']))
    }
    if (pathname === '/api/digital-employee-types/dev') return json(TYPE)
    if (pathname.endsWith('/dev/employees')) return json({ items: [employee()] })
    if (pathname.endsWith('/dev/job-templates')) return json({ items: [jobTemplate()] })
    if (pathname.endsWith('/tools')) return json({ items: [tool()] })
    if (pathname === '/api/users/lookup') return json([])
    return json({ items: [] })
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  appQueryClient.clear()
})

describe('an open page of a digital employee type follows what the account may do with', () => {
  test.each(LISTS)('its %s', async (_what, search, card) => {
    mayEdit = true
    await openPage(search, card)
    await waitFor(() => expect([edits(), onlyReads()]).toEqual([true, false]))

    const connection = sockets.instances.filter((socket) => socket.url.includes('/ws/authority'))
    for (const allowed of [false, true]) {
      mayEdit = allowed
      act(() => connection.at(-1)!.emitMessage({ type: 'resource-acl.changed' }))
      await waitFor(() => expect([edits(), onlyReads()]).toEqual([allowed, !allowed]))
    }
  })
})
