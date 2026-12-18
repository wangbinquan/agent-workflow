// RFC-720 — a scripted walk over the employee case members routes (GET / PUT `/api/employee-cases/:id/members`) and
// the frames they announce on the application's tasks-list topic, with every id replaced by a stable label. The
// behaviour test pins the walk's transcript (recorded on HEAD 00d781f73, both engines identical) so that moving the
// membership rules out of bootstrap into digital-employee's application cannot change a status, a body, an error code,
// a frame or its audience.
import { SYSTEM_USER_ID } from '@agent-workflow/shared'
import type { Hono } from 'hono'
import { ulid } from 'ulid'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { TasksListRealtimeTopic } from '@/modules/task-execution/composition'
import { createSession } from './auth/sessionStore'
import { createUser } from './userFixture'

export const EMPLOYEE_CASE_DAEMON_TOKEN = 'a'.repeat(64)
const NOW = 1_700_000_000_000

export interface TranscriptStep {
  readonly step: string
  readonly status: number
  readonly body: unknown
  /** Frames the topic delivered while the request ran (published before the response resolved). */
  readonly frames: readonly unknown[]
}

export async function seedEmployeeCase(
  db: PersistenceDb,
  ownerUserId: string | null,
  id: string = ulid(),
): Promise<string> {
  const { employeeCases } = tablesOf(db)
  await insertOne(db, employeeCases, {
    id,
    name: `case-${id.slice(-6)}`,
    employeeId: 'employee-1',
    employeeRevision: 1,
    typeId: 'development',
    typeRevision: 10,
    primaryContextId: `context-${id}`,
    executionPolicyRevision: 1,
    ownerUserId,
    state: 'active',
    revision: 1,
    writerGeneration: 1,
    createdAt: NOW,
    updatedAt: NOW,
  })
  return id
}

export async function seedEmployeeCaseMember(
  db: PersistenceDb,
  caseId: string,
  userId: string,
  role: 'collaborator' | 'observer',
): Promise<void> {
  const { employeeCaseMembers } = tablesOf(db)
  await insertOne(db, employeeCaseMembers, { caseId, userId, role, addedBy: 'seed', addedAt: NOW })
}

/** Replace every known id (longest first) by its label, recursively; sets become sorted arrays. */
function normalize(value: unknown, labels: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string') {
    let text = value
    for (const [id, label] of [...labels].sort(([a], [b]) => b.length - a.length))
      text = text.split(id).join(label)
    return text
  }
  if (value instanceof Set) return [...value].map((v) => normalize(v, labels)).sort()
  if (Array.isArray(value)) return value.map((v) => normalize(v, labels))
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, normalize(v, labels)]))
  return value
}

/**
 * The walk. Users: owner, collaborator, observer, stranger, admin (bypass + tasks:read:all), a disabled and an invited
 * account and an id no account has; cases: A (owned; a collaborator, an observer and a disabled observer), B (no owner),
 * C (owned by the system user, one collaborator).
 */
export async function employeeCaseMembersTranscript(input: {
  readonly db: PersistenceDb
  readonly app: Hono
  readonly tasksList: TasksListRealtimeTopic
}): Promise<TranscriptStep[]> {
  const { db, app, tasksList } = input
  const labels = new Map<string, string>()
  const tokens = new Map<string, string>()
  const user = async (
    label: string,
    role: 'admin' | 'user',
    status: 'active' | 'disabled' | 'invited',
  ): Promise<string> => {
    const row = await createUser(db, {
      username: `rfc720-${label}`,
      displayName: `RFC-720 ${label}`,
      role,
      ...(status === 'invited' ? {} : { password: 'longEnoughPassword' }),
      status,
    })
    labels.set(row.id, `<${label}>`)
    if (status === 'active') tokens.set(label, (await createSession({ db, userId: row.id })).token)
    return row.id
  }
  const owner = await user('owner', 'user', 'active')
  const collaborator = await user('collaborator', 'user', 'active')
  const observer = await user('observer', 'user', 'active')
  const stranger = await user('stranger', 'user', 'active')
  const admin = await user('admin', 'admin', 'active')
  const disabled = await user('disabled', 'user', 'disabled')
  const invited = await user('invited', 'user', 'invited')
  const ghost = 'rfc720-ghost-account'
  tokens.set('daemon', EMPLOYEE_CASE_DAEMON_TOKEN)

  const caseA = await seedEmployeeCase(db, owner)
  const caseB = await seedEmployeeCase(db, null)
  const caseC = await seedEmployeeCase(db, SYSTEM_USER_ID)
  const missing = ulid()
  labels.set(caseA, '<case-A>')
  labels.set(caseB, '<case-B>')
  labels.set(caseC, '<case-C>')
  labels.set(missing, '<case-missing>')
  await seedEmployeeCaseMember(db, caseA, collaborator, 'collaborator')
  await seedEmployeeCaseMember(db, caseA, observer, 'observer')
  await seedEmployeeCaseMember(db, caseA, disabled, 'observer')
  await seedEmployeeCaseMember(db, caseC, collaborator, 'collaborator')

  const frames: unknown[] = []
  const stop = tasksList.subscribe(tasksList.key, (message, context) => {
    frames.push({ message, context })
  })
  const transcript: TranscriptStep[] = []
  const call = async (
    step: string,
    who: string,
    target: string,
    init?: { readonly method: 'PUT' | 'POST'; readonly body: string },
  ): Promise<void> => {
    frames.length = 0
    const headers = new Headers({ Authorization: `Bearer ${tokens.get(who)!}` })
    if (init !== undefined) headers.set('content-type', 'application/json')
    // A case id names its members panel; a path is taken as given (the launch route).
    const path = target.startsWith('/api/') ? target : `/api/employee-cases/${target}/members`
    const response = await app.request(path, {
      ...(init ?? {}),
      headers,
    })
    // Read the frames before awaiting the body: they were delivered while the handler ran.
    const delivered = [...frames]
    const text = await response.text()
    let body: unknown = text
    try {
      body = JSON.parse(text) as unknown
    } catch {
      // not JSON: keep the text
    }
    transcript.push({
      step,
      status: response.status,
      body: normalize(body, labels),
      frames: normalize(delivered, labels) as unknown[],
    })
  }
  const put = (body: unknown) => ({ method: 'PUT' as const, body: JSON.stringify(body) })
  try {
    for (const who of ['owner', 'collaborator', 'observer', 'admin', 'stranger', 'daemon'])
      await call(`GET A as ${who}`, who, caseA)
    await call('GET missing as admin', 'admin', missing)
    await call('GET B (no owner) as admin', 'admin', caseB)
    await call('GET B (no owner) as owner', 'owner', caseB)
    await call('GET C (system owner) as collaborator', 'collaborator', caseC)
    await call('PUT A empty body', 'owner', caseA, put({}))
    await call('PUT A unparsable body', 'owner', caseA, { method: 'PUT', body: 'not json' })
    await call(
      'PUT A owner role',
      'owner',
      caseA,
      put({ members: [{ userId: owner, role: 'owner' }] }),
    )
    for (const who of ['collaborator', 'observer', 'stranger'])
      await call(`PUT A as ${who}`, who, caseA, put({ members: [] }))
    await call(
      'PUT A system user',
      'owner',
      caseA,
      put({ members: [{ userId: SYSTEM_USER_ID, role: 'observer' }] }),
    )
    await call(
      'PUT A inactive references (members first, owner last)',
      'owner',
      caseA,
      put({
        ownerUserId: disabled,
        members: [
          { userId: ghost, role: 'observer' },
          { userId: invited, role: 'collaborator' },
          { userId: collaborator, role: 'collaborator' },
          { userId: ghost, role: 'collaborator' },
        ],
      }),
    )
    await call(
      'PUT A owner as only invalid reference',
      'owner',
      caseA,
      put({ ownerUserId: SYSTEM_USER_ID }),
    )
    await call(
      'PUT A replace with duplicates (last wins)',
      'owner',
      caseA,
      put({
        members: [
          { userId: observer, role: 'collaborator' },
          { userId: observer, role: 'observer' },
          { userId: collaborator, role: 'collaborator' },
        ],
      }),
    )
    await call('PUT A transfer owner', 'owner', caseA, put({ ownerUserId: collaborator }))
    await call('PUT A by the former owner', 'owner', caseA, put({ members: [] }))
    await call(
      'PUT A by bypass',
      'admin',
      caseA,
      put({ members: [{ userId: stranger, role: 'observer' }] }),
    )
    await call(
      'PUT A new owner lists itself',
      'collaborator',
      caseA,
      put({
        ownerUserId: collaborator,
        members: [
          { userId: collaborator, role: 'collaborator' },
          { userId: owner, role: 'observer' },
        ],
      }),
    )
    await call('PUT B transfer from no owner', 'admin', caseB, put({ ownerUserId: owner }))
    await call('PUT C transfer from the system user', 'admin', caseC, put({ ownerUserId: admin }))
    await call(
      'PUT C as daemon',
      'daemon',
      caseC,
      put({ members: [{ userId: observer, role: 'observer' }] }),
    )
    for (const who of ['owner', 'collaborator', 'observer', 'stranger', 'admin'])
      await call(`GET A after as ${who}`, who, caseA)
    await call('GET B after as owner', 'owner', caseB)
    await call('GET C after as admin', 'admin', caseC)
    await call('GET C after as collaborator', 'collaborator', caseC)
    // The launch route checks its collaborators with the same rule before it launches anything (the employee below
    // does not exist: a request that passes the check fails on the launch instead).
    const launch = '/api/digital-employees/rfc720-employee-without-row/cases'
    const collaborators = (ids: readonly string[]) => ({
      method: 'POST' as const,
      body: JSON.stringify({ body: 'x', advanced: { collaboratorUserIds: ids } }),
    })
    await call(
      'POST launch with inactive collaborators',
      'admin',
      launch,
      collaborators([ghost, disabled, SYSTEM_USER_ID, collaborator, invited, ghost]),
    )
    await call(
      'POST launch with active collaborators',
      'admin',
      launch,
      collaborators([collaborator]),
    )
    await call('POST launch without collaborators', 'admin', launch, {
      method: 'POST',
      body: JSON.stringify({ body: 'x' }),
    })
  } finally {
    stop()
  }
  return transcript
}
