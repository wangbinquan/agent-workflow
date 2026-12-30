// RFC-746 D — the places where a person's text comes in, one by one (the table of design D1), over HTTP and MCP on both
// engines. Before: SQLite answered 201 and kept the character in descriptions, titles and names, where it stopped a later
// move to PostgreSQL; PostgreSQL answered 500 for the same request, and for an address or a login name that held one. Now
// both answer 422 with the place, and nothing is written.

import { expect, test } from 'bun:test'
import type { Hono } from 'hono'
import type { Table } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { createPat } from './helpers/auth/patStore'
import { createSession } from './helpers/auth/sessionStore'
import { readTaskFixtures } from './helpers/model'
import {
  describeEachProviderHttpApplication,
  type ProviderHttpApplicationScope,
} from './helpers/providerHttpApplicationScope'
import { createUser } from './helpers/userFixture'

const DAEMON_TOKEN = 'n'.repeat(64)
const PASSWORD = 'longEnoughPassword'
const NUL_TEXT = 'boom\u0000bang'

interface World {
  readonly app: Hono
  readonly db: PersistenceDb
  /** Session tokens. */
  readonly admin: string
  readonly member: string
  /** An access token of the administrator, for MCP. */
  readonly pat: string
}

async function world(scope: ProviderHttpApplicationScope): Promise<World> {
  const { db } = scope.harness
  const { app } = await scope.open()
  const user = (username: string, role: 'admin' | 'user') =>
    createUser(db, { username, displayName: username, role, password: PASSWORD })
  const admin = await user('nul-admin', 'admin')
  const member = await user('nul-member', 'user')
  const { token: pat } = await createPat({
    db,
    userId: admin.id,
    name: 'nul',
    scopes: ['agents:read', 'agents:create', 'workflows:create', 'memory:read'],
    purpose: 'general',
  })
  return {
    app,
    db,
    admin: (await createSession({ db, userId: admin.id })).token,
    member: (await createSession({ db, userId: member.id })).token,
    pat,
  }
}

interface Answer {
  readonly status: number
  readonly body: {
    readonly code?: string
    readonly message?: string
    readonly details?: { readonly field?: string; readonly near?: string }
  }
}

async function send(
  app: Hono,
  token: string | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> {
  const form = body instanceof FormData
  const response = await app.request(path, {
    method,
    headers: {
      ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
      ...(form || body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Answer['body']) }
}

/** The text a model sees: the refused call's error, or the result. */
async function callTool(
  app: Hono,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ readonly refused: boolean; readonly text: string }> {
  const response = await app.request('/api/mcp', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  expect(response.status).toBe(200)
  const line = (await response.text()).split('\n').find((l) => l.startsWith('data: '))!
  const { result } = JSON.parse(line.slice('data: '.length)) as {
    result: { isError?: boolean; content: ReadonlyArray<{ text: string }> }
  }
  return { refused: result.isError === true, text: result.content.map(({ text }) => text).join('') }
}

const REFUSED_FIELD = (answer: Answer) => [
  answer.status,
  answer.body.code,
  answer.body.details?.field,
]

const agent = (over: Record<string, unknown> = {}) => ({
  name: 'nul-agent',
  description: 'fine',
  outputs: [],
  syncOutputsOnIterate: true,
  permission: {},
  skills: [],
  dependsOn: [],
  mcp: [],
  plugins: [],
  frontmatterExtra: {},
  bodyMd: 'fine',
  ...over,
})
const workflow = (label: string, description = 'fine') => ({
  name: 'nul-workflow',
  description,
  definition: {
    $schema_version: 5,
    inputs: [{ kind: 'text', key: 'topic', label, required: false }],
    nodes: [{ id: 'topic', kind: 'input', inputKey: 'topic', position: { x: 0, y: 0 } }],
    edges: [],
  },
})
const skill = (over: Record<string, unknown> = {}) => ({
  name: 'nul-skill',
  description: 'fine',
  bodyMd: 'fine',
  ...over,
})
const mcp = (over: Record<string, unknown> = {}) => ({
  name: 'nul-mcp',
  description: 'fine',
  type: 'local',
  config: { command: ['echo'] },
  ...over,
})
const memory = (over: Record<string, unknown> = {}) => ({
  scopeType: 'global',
  scopeId: null,
  title: 'fine',
  bodyMd: 'fine',
  ...over,
})
const token = (name: string) => ({ name, scopes: [], purpose: 'general' })

/** What is created, where its text is wrong, and the same request with nothing wrong in it. */
const CREATIONS: ReadonlyArray<{
  readonly path: string
  readonly table: (tables: ReturnType<typeof tablesOf>) => Table
  readonly fine: unknown
  readonly refused: ReadonlyArray<readonly [string, unknown]>
}> = [
  {
    path: '/api/agents',
    table: (t) => t.agents,
    fine: agent(),
    refused: [
      ['description', agent({ description: NUL_TEXT })],
      ['bodyMd', agent({ bodyMd: NUL_TEXT })],
      ['outputs.0', agent({ outputs: [NUL_TEXT] })],
      ['frontmatterExtra.note', agent({ frontmatterExtra: { note: NUL_TEXT } })],
    ],
  },
  {
    path: '/api/workflows',
    table: (t) => t.workflows,
    fine: workflow('fine'),
    refused: [
      ['description', workflow('fine', NUL_TEXT)],
      ['definition.inputs.0.label', workflow(NUL_TEXT)],
    ],
  },
  {
    path: '/api/skills',
    table: (t) => t.skills,
    fine: skill(),
    refused: [
      ['description', skill({ description: NUL_TEXT })],
      ['bodyMd', skill({ bodyMd: NUL_TEXT })],
    ],
  },
  {
    path: '/api/mcps',
    table: (t) => t.mcps,
    fine: mcp(),
    refused: [
      ['description', mcp({ description: NUL_TEXT })],
      ['config.command.1', mcp({ config: { command: ['echo', NUL_TEXT] } })],
    ],
  },
  {
    path: '/api/memories',
    table: (t) => t.memories,
    fine: memory(),
    refused: [
      ['title', memory({ title: NUL_TEXT })],
      ['bodyMd', memory({ bodyMd: NUL_TEXT })],
    ],
  },
  {
    path: '/api/auth/pats',
    table: (t) => t.userPats,
    fine: token('fine'),
    refused: [['name', token(NUL_TEXT)]],
  },
]

describeEachProviderHttpApplication(
  'RFC-746 — a NUL character a person sends',
  {
    token: DAEMON_TOKEN,
    opencodeVersion: null,
    dbVersion: 1,
    tempPrefix: 'aw-rfc746-entrances-',
  },
  (scope) => {
    test('is refused in every creation, and only the request without it leaves a row', async () => {
      const { app, db, admin } = await world(scope)
      for (const { path, table, fine, refused } of CREATIONS) {
        const rows = async () => (await db.select().from(table(tablesOf(db)))).length
        const before = await rows()
        for (const [field, body] of refused) {
          const answer = await send(app, admin, 'POST', path, body)
          expect([path, ...REFUSED_FIELD(answer)]).toEqual([path, 422, 'text-nul-character', field])
          expect(answer.body.details!.near).toBe('boom␀bang')
          expect(answer.body.message).toContain(`field '${field}'`)
        }
        expect([path, await rows()]).toEqual([path, before])
        const created = await send(app, admin, 'POST', path, fine)
        expect([path, created.status, created.body.code]).toEqual([path, 201, undefined])
        expect([path, await rows()]).toEqual([path, before + 1])
      }
    })

    test('is refused in an address, with the same answer for a member, an administrator and the daemon', async () => {
      const { app, admin, member } = await world(scope)
      for (const [path, field] of [
        ['/api/agents/a%00b', 'id'],
        ['/api/memories?search=a%00b', 'search'],
        ['/api/tasks/a%00b', 'id'],
        ['/api/tasks/a%00b/diff', 'id'],
      ] as const) {
        const answers = [
          await send(app, member, 'GET', path),
          await send(app, admin, 'GET', path),
          await send(app, DAEMON_TOKEN, 'GET', path),
        ]
        expect([path, ...REFUSED_FIELD(answers[0]!)]).toEqual([
          path,
          422,
          'text-nul-character',
          field,
        ])
        expect(answers[0]!.body.details!.near).toBe('a␀b')
        expect(answers[1]).toEqual(answers[0]!)
        expect(answers[2]).toEqual(answers[0]!)
      }
    })

    test('is refused in a login name before anybody is looked up', async () => {
      const { app } = await world(scope)
      const refused = await send(app, null, 'POST', '/api/auth/login', {
        username: 'nul\u0000admin',
        password: PASSWORD,
      })
      expect(REFUSED_FIELD(refused)).toEqual([422, 'text-nul-character', 'username'])
      const allowed = await send(app, null, 'POST', '/api/auth/login', {
        username: 'nul-admin',
        password: PASSWORD,
      })
      expect(allowed.status).toBe(200)
    })

    test('is refused over MCP, and the one sentence a model sees names the place', async () => {
      const { app, db, pat } = await world(scope)
      const { agents, workflows } = tablesOf(db)
      const before = [
        (await db.select().from(agents)).length,
        (await db.select().from(workflows)).length,
      ]
      expect(
        await callTool(app, pat, 'resource_write', {
          kind: 'agents',
          method: 'create',
          body: agent({ description: NUL_TEXT }),
        }),
      ).toEqual({
        refused: true,
        text: 'text-nul-character: field \'description\' contains the NUL character (U+0000), which text cannot hold: "boom␀bang"',
      })
      const label = await callTool(app, pat, 'resource_write', {
        kind: 'workflows',
        method: 'create',
        body: workflow(NUL_TEXT),
      })
      expect(label.refused).toBe(true)
      expect(label.text).toStartWith("text-nul-character: field 'definition.inputs.0.label' ")
      expect([
        (await db.select().from(agents)).length,
        (await db.select().from(workflows)).length,
      ]).toEqual(before)

      const read = await callTool(app, pat, 'resource_read', {
        kind: 'agents',
        method: 'get',
        id: 'a\u0000b',
      })
      expect(read.refused).toBe(true)
      expect(read.text).toStartWith("text-nul-character: field 'id' ")
      const search = await callTool(app, pat, 'resource_read', {
        kind: 'memory',
        method: 'list',
        query: { search: 'a\u0000b' },
      })
      expect(search.refused).toBe(true)
      expect(search.text).toStartWith("text-nul-character: field 'search' ")
    })

    // The page sends the JSON of a launch as a file part; a script may send it as a text field.
    test('is refused in the JSON of a launch form, sent as a file or as a text, on both launch routes', async () => {
      const { app, db, admin } = await world(scope)
      const payload = JSON.stringify({ name: 'launch', scratch: true, inputs: { topic: NUL_TEXT } })
      for (const path of ['/api/tasks', '/api/agents/any-agent/tasks']) {
        for (const part of [new Blob([payload], { type: 'application/json' }), payload]) {
          const form = new FormData()
          form.append('payload', part as string)
          const answer = await send(app, admin, 'POST', path, form)
          expect([path, ...REFUSED_FIELD(answer)]).toEqual([
            path,
            422,
            'text-nul-character',
            'payload.inputs.topic',
          ])
        }
      }
      expect(await readTaskFixtures(db)).toEqual([])
    })

    // Half a character is nothing a person could have typed, so it is replaced and not refused. The two lists of a code
    // host are JSON that PostgreSQL parses: it used to answer 500 where SQLite saved them.
    test('half a character in the addresses of a code host is replaced, and the host is saved', async () => {
      const { app, db, admin } = await world(scope)
      const half = '\u{1f600}'.slice(0, 1)
      const saved = await send(app, admin, 'PUT', '/api/code-hosts/gitlab', {
        baseUrl: 'https://gitlab.example.test/api/v4',
        token: 'glpat-nul-text',
        repositoryUrlPrefixes: [`https://mirror.example.test/team${half}`],
        transportMappings: [
          {
            sshHost: 'git.example.test',
            sshPathPrefix: `team${half}`,
            httpBaseUrl: 'https://mirror.example.test',
          },
        ],
      })
      expect(saved.status).toBe(200)
      const { codeHostConnections } = tablesOf(db)
      const [row] = await db.select().from(codeHostConnections)
      expect(JSON.parse(row!.repositoryUrlPrefixesJson)).toEqual([
        'https://mirror.example.test/team\ufffd',
      ])
      expect(JSON.parse(row!.transportMappingsJson)).toMatchObject([
        { sshPathPrefix: 'team\ufffd' },
      ])
      // The page reads the lists back from the row, so it shows what is stored.
      const listed = await app.request('/api/code-hosts', {
        headers: { Authorization: `Bearer ${admin}` },
      })
      expect(await listed.text()).toContain('https://mirror.example.test/team\ufffd')
    })
  },
)
