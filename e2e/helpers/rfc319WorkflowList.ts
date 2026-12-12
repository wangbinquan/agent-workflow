// RFC-319 / RFC-696 T3c: shared workflow list & ACL E2E harness for
// `e2e/rfc319-workflow-list-and-acl.spec.ts` (WF-03/04/05/50) and
// `e2e/rfc319-workflow-acl-matrix.spec.ts` (WF-06/08/48/51/53).
import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startDaemon, type DaemonHandle } from '../harness'

export const PASSWORD = 'Rfc319WorkflowPass!1'

/** RFC-223 PR-4 的确定性内建 id（modules/resource-catalog/domain/systemResources.ts:44）。 */
export const BUILTIN_FUSION_WORKFLOW_ID = '00000000000000000000000002'
export const BUILTIN_FUSION_WORKFLOW_NAME = 'aw-skill-fusion'

export interface SeededUser {
  username: string
  userId: string
  token: string
}

export interface WorkflowRow {
  id: string
  name: string
  description: string
  version: number
  updatedAt: number
  nodeCount?: number
  ownerUserId?: string | null
  visibility?: 'public' | 'private'
  builtin?: boolean
}

export interface WorkflowDetailRow extends WorkflowRow {
  snapshotHash: string
  definition: Record<string, unknown>
}

export interface RefusalBody {
  code: string
  message?: string
  details?: {
    referenceCount?: number
    scheduledCount?: number
    visibleScheduled?: Array<{ id: string; name: string }>
    hiddenCount?: number
  }
}

export function createRfc319WorkflowListHarness(options: { readonly slowHold?: boolean } = {}) {
  let daemon: DaemonHandle | undefined
  let holdDir: string | undefined
  let holdFile = ''
  let daemonHome: string | undefined
  let sequence = 0
  const publicisedInTest: Array<{ owner: SeededUser; id: string }> = []

  function requireDaemon(): DaemonHandle {
    if (daemon === undefined) throw new Error('RFC-319 workflow harness daemon is not running')
    return daemon
  }

  async function raw(
    token: string,
    path: string,
    init?: RequestInit,
  ): Promise<{ status: number; body: string }> {
    const res = await fetch(`${requireDaemon().baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
      },
    })
    return { status: res.status, body: await res.text() }
  }

  async function json<T>(
    token: string,
    path: string,
    init: RequestInit | undefined,
    what: string,
  ): Promise<T> {
    const res = await raw(token, path, init)
    expect(res.status < 400, `${what}: HTTP ${res.status} ${res.body}`).toBe(true)
    return JSON.parse(res.body) as T
  }

  function newMutationId(): string {
    const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
    let out = '01'
    for (let i = 0; i < 24; i += 1) {
      out += alphabet[Math.floor(Math.random() * alphabet.length)]
    }
    return out
  }

  function nextTag(prefix: string): string {
    sequence += 1
    return `${prefix}-${sequence}`
  }

  async function seedUser(tag: string, role: 'user' | 'guest' = 'user'): Promise<SeededUser> {
    const active = requireDaemon()
    const username = `rfc319w-u-${tag}`
    const created = await json<{ id: string }>(
      active.token,
      '/api/users',
      {
        method: 'POST',
        body: JSON.stringify({
          username,
          displayName: username,
          email: `${username}@example.com`,
          role,
          password: PASSWORD,
        }),
      },
      `seed user ${username}`,
    )
    const login = await fetch(`${active.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: PASSWORD }),
    })
    expect(login.ok, `login ${username}: HTTP ${login.status}`).toBe(true)
    const { sessionToken } = (await login.json()) as { sessionToken: string }
    return { username, userId: created.id, token: sessionToken }
  }

  function definitionWithInputs(count: number): Record<string, unknown> {
    return {
      $schema_version: 5,
      inputs: Array.from({ length: count }, (_unused, i) => ({
        kind: 'text',
        key: `k${i + 1}`,
        label: `K${i + 1}`,
        required: false,
      })),
      nodes: Array.from({ length: count }, (_unused, i) => ({
        id: `in_${i + 1}`,
        kind: 'input',
        inputKey: `k${i + 1}`,
        position: { x: i * 220, y: 0 },
      })),
      edges: [],
    }
  }

  async function seedWorkflow(
    owner: SeededUser,
    name: string,
    description: string,
    nodeCount: number,
  ): Promise<WorkflowDetailRow> {
    return json<WorkflowDetailRow>(
      owner.token,
      '/api/workflows',
      {
        method: 'POST',
        body: JSON.stringify({
          name,
          description,
          definition: definitionWithInputs(nodeCount),
        }),
      },
      `seed workflow ${name}`,
    )
  }

  async function getWorkflow(token: string, id: string): Promise<WorkflowDetailRow> {
    return json<WorkflowDetailRow>(token, `/api/workflows/${id}`, undefined, `read workflow ${id}`)
  }

  async function listWorkflows(token: string): Promise<WorkflowRow[]> {
    return json<WorkflowRow[]>(token, '/api/workflows', undefined, 'list workflows')
  }

  async function saveWorkflow(
    owner: SeededUser,
    current: WorkflowDetailRow,
    next: { name?: string; description?: string; definition?: Record<string, unknown> },
  ): Promise<{ status: number; body: string }> {
    return raw(owner.token, `/api/workflows/${current.id}`, {
      method: 'PUT',
      body: JSON.stringify({
        expectedVersion: current.version,
        clientMutationId: newMutationId(),
        snapshot: {
          name: next.name ?? current.name,
          description: next.description ?? current.description,
          definition: next.definition ?? current.definition,
        },
      }),
    })
  }

  async function deleteWorkflowRequest(
    actor: SeededUser,
    workflow: Pick<WorkflowRow, 'id' | 'name' | 'version'>,
  ): Promise<{ status: number; body: string }> {
    return raw(actor.token, `/api/workflows/${workflow.id}`, {
      method: 'DELETE',
      body: JSON.stringify({
        confirm: workflow.name,
        expectedVersion: workflow.version,
        clientMutationId: newMutationId(),
      }),
    })
  }

  async function putAcl(
    actor: SeededUser,
    workflowId: string,
    body: {
      visibility?: 'public' | 'private'
      grants?: Array<{ userId: string; level: 'read' | 'write' }>
      ownerUserId?: string
    },
  ): Promise<{ status: number; body: string }> {
    const acl = await json<{ resourceId: string; aclRevision: number }>(
      actor.token,
      `/api/workflows/${workflowId}/acl`,
      undefined,
      'read acl before write',
    )
    return raw(actor.token, `/api/workflows/${workflowId}/acl`, {
      method: 'PUT',
      body: JSON.stringify({
        ...body,
        expectedResourceId: acl.resourceId,
        expectedAclRevision: acl.aclRevision,
      }),
    })
  }

  async function makePublicForThisTest(owner: SeededUser, workflowId: string): Promise<void> {
    const res = await putAcl(owner, workflowId, { visibility: 'public' })
    expect(res.status, `把工作流 ${workflowId} 转公开失败：${res.body}`).toBe(200)
    publicisedInTest.push({ owner, id: workflowId })
  }

  async function workflowsOwnedBy(user: SeededUser): Promise<WorkflowRow[]> {
    return (await listWorkflows(user.token)).filter((w) => w.ownerUserId === user.userId)
  }

  async function openAs(
    browser: Browser,
    token: string,
  ): Promise<{ context: BrowserContext; page: Page }> {
    const context = await browser.newContext()
    await context.addInitScript(
      ([baseUrl, tok]) => {
        window.localStorage.setItem('agent-workflow.baseUrl', baseUrl)
        window.localStorage.setItem('agent-workflow.token', tok)
        window.localStorage.setItem('aw-language', 'en-US')
      },
      [requireDaemon().baseUrl, token] as const,
    )
    return { context, page: await context.newPage() }
  }

  async function metaChips(page: Page, name: string): Promise<string[]> {
    return page
      .getByTestId(`workflow-card-${name}`)
      .locator('.gallery-card__meta > span')
      .allTextContents()
  }

  async function badgeChips(page: Page, name: string): Promise<string[]> {
    return page
      .getByTestId(`workflow-card-${name}`)
      .locator('.gallery-card__badges > *')
      .allTextContents()
  }

  async function cardOrder(page: Page): Promise<string[]> {
    return page.getByTestId('gallery-grid').locator('.gallery-card__name').allTextContents()
  }

  async function openWorkflowActions(page: Page) {
    const dialog = page.getByTestId('workflow-actions-dialog')
    if ((await dialog.count()) === 0) {
      await page.getByTestId('workflow-more-actions').click()
    }
    await expect(
      dialog,
      '编辑器 More 打不开 ⇒ 复制 / 改名 / 权限 / 删除四项一项都够不着',
    ).toBeVisible()
    return dialog
  }

  async function openWorkflowAcl(page: Page) {
    await openWorkflowActions(page)
    await page.getByTestId('workflow-acl-button').click()
    const dialog = page.getByTestId('workflow-acl-dialog')
    await expect(dialog.getByTestId('acl-panel')).toBeVisible()
    return dialog
  }

  async function setup(): Promise<void> {
    daemonHome = mkdtempSync(join(tmpdir(), 'aw-rfc319-wf-home-'))
    writeFileSync(join(daemonHome, '.demo-seeded'), `${String(Date.now())}\n`)
    if (options.slowHold) {
      holdDir = mkdtempSync(join(tmpdir(), 'aw-rfc319-wf-hold-'))
      holdFile = join(holdDir, 'hold')
      daemon = await startDaemon({
        home: daemonHome,
        stubMode: 'slow',
        extraEnv: { STUB_OPENCODE_HOLD_FILE: holdFile },
      })
    } else {
      daemon = await startDaemon({
        home: daemonHome,
      })
    }
  }

  async function cleanupPublicised(): Promise<void> {
    for (const row of publicisedInTest.splice(0)) {
      const acl = await raw(row.owner.token, `/api/workflows/${row.id}/acl`)
      if (acl.status !== 200) continue
      const parsed = JSON.parse(acl.body) as { resourceId: string; aclRevision: number }
      await raw(row.owner.token, `/api/workflows/${row.id}/acl`, {
        method: 'PUT',
        body: JSON.stringify({
          visibility: 'private',
          expectedResourceId: parsed.resourceId,
          expectedAclRevision: parsed.aclRevision,
        }),
      })
    }
  }

  async function teardown(): Promise<void> {
    if (holdFile) {
      try {
        rmSync(holdFile, { force: true })
      } catch {
        /* best-effort */
      }
    }
    const active = daemon
    daemon = undefined
    if (active !== undefined) await active.stop()
    for (const dir of [holdDir, daemonHome]) {
      try {
        if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
      } catch {
        /* best-effort */
      }
    }
  }

  return {
    get daemon(): DaemonHandle {
      return requireDaemon()
    },
    get holdFile(): string {
      return holdFile
    },
    raw,
    json,
    newMutationId,
    nextTag,
    seedUser,
    definitionWithInputs,
    seedWorkflow,
    getWorkflow,
    listWorkflows,
    saveWorkflow,
    deleteWorkflowRequest,
    putAcl,
    makePublicForThisTest,
    workflowsOwnedBy,
    openAs,
    metaChips,
    badgeChips,
    cardOrder,
    openWorkflowActions,
    openWorkflowAcl,
    setup,
    cleanupPublicised,
    teardown,
  }
}
