// RFC-739 — `bootstrap/` puts parts together, and runs the daemon's program; it does no module's work.
//
// Why this exists: RFC-737 held `bootstrap/daemonModules/` to the assembly rules and took the rest of the folder for the program
// without looking at it. Two business decisions, ten SQL statements, permission names and a whole upgrade program stood there. The
// assembly rules now hold everywhere but in the eleven files of `PROGRAM_FILES` (`wiringFiles.ts`; `rfc515` judges the rest), and
// this file holds what is left:
//   · the register says what each program file decides, and names no file that would pass as an assembly file;
//   · the program reaches no storage and no process, reads no format, and hands a module no function that decides for it;
//   · the environment variables and the settings it decides by are the ones listed here;
//   · nothing in the folder, program or not, holds SQL, a domain error or a permission name.
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { assemblyFindings } from './assemblyRules'
import { backendUnits, sourceUnit, type SourceUnit } from './census'
import {
  decidingSettings,
  environmentReads,
  moduleWorkFindings,
  programFindings,
} from './programRules'
import { isWiringFile, PROGRAM_FILES } from './wiringFiles'

const ROOT = resolve(import.meta.dir, '../../../..')
const BOOTSTRAP = 'packages/backend/src/bootstrap/'
const UNITS = backendUnits(ROOT)
const FOLDER = UNITS.filter((unit) => unit.path.startsWith(BOOTSTRAP))
const PROGRAMS = FOLDER.filter((unit) => !isWiringFile(unit.path))

/** What the operator can set from outside to change how the daemon starts. */
const SWITCHES = [
  'AGENT_WORKFLOW_DEV_LOCK_HANDOFF_MS',
  'AGENT_WORKFLOW_DEV_TYPE_PACKAGE_OVERLAY',
  'AGENT_WORKFLOW_SKIP_INTEGRITY_CHECK',
  'LOG_LEVEL',
]
/** The settings the program itself decides by; every other one it hands on. */
const SETTINGS = ['bindHost', 'bindPort', 'logLevel']

function registerErrors(
  programs: Readonly<Record<string, string>>,
  units: readonly SourceUnit[],
): string[] {
  return Object.entries(programs).flatMap(([file, decides]) => {
    const unit = units.find(({ path }) => path === BOOTSTRAP + file)
    if (unit === undefined) return [`${file}: no such file`]
    return [
      ...(decides.trim().length < 20 ? [`${file}: does not say what it decides`] : []),
      ...(assemblyFindings(unit.source).length === 0 ? [`${file}: only assembles`] : []),
    ]
  })
}

const allOf = (
  units: readonly SourceUnit[],
  read: (source: SourceUnit['source']) => readonly string[],
): string[] => [...new Set(units.flatMap((unit) => read(unit.source)))].sort()

const said = (
  units: readonly SourceUnit[],
  find: (source: SourceUnit['source']) => readonly { rule: string; line: number; text: string }[],
): string[] =>
  units.flatMap((unit) =>
    find(unit.source).map(({ rule, line, text }) => `${unit.path}:${line} ${rule}: ${text}`),
  )

describe('live corpus', () => {
  test('the register and the folder agree', () => {
    expect(UNITS.length).toBeGreaterThanOrEqual(2000)
    expect(FOLDER.length).toBeGreaterThanOrEqual(70)
    expect(registerErrors(PROGRAM_FILES, FOLDER)).toEqual([])
    expect(PROGRAMS.map(({ path }) => path.slice(BOOTSTRAP.length)).sort()).toEqual(
      Object.keys(PROGRAM_FILES).sort(),
    )
  })

  test('the program does no module’s work and hands no module a decision', () => {
    expect(said(PROGRAMS, programFindings)).toEqual([])
  })

  test('the program decides by the registered switches and settings, one for one', () => {
    expect(allOf(PROGRAMS, environmentReads)).toEqual(SWITCHES)
    expect(allOf(PROGRAMS, decidingSettings)).toEqual(SETTINGS)
  })

  test('nothing in bootstrap/ holds SQL, a domain error or a permission name', () => {
    expect(said(FOLDER, moduleWorkFindings)).toEqual([])
  })
})

describe('what the register would let through is refused', () => {
  const program = 'export function start(input: any) { if (input.count > 3) return null; return 1 }'

  test('a new file with a decision, and any program file whose row is gone, are assembly files', () => {
    const unit = sourceUnit(BOOTSTRAP + 'probe.ts', program)
    expect(isWiringFile(unit.path)).toBe(true)
    expect(assemblyFindings(unit.source).map(({ rule }) => rule)).toEqual(['branch'])
    for (const { path, source } of PROGRAMS) {
      const file = path.slice(BOOTSTRAP.length)
      const { [file]: _gone, ...rest } = PROGRAM_FILES
      expect(isWiringFile(path, rest), file).toBe(true)
      expect(assemblyFindings(source).length, file).toBeGreaterThan(0)
    }
  })

  test('a row without its file, without a reason, or for a file that only assembles', () => {
    const units = [
      sourceUnit(BOOTSTRAP + 'a.ts', program),
      sourceUnit(BOOTSTRAP + 'b.ts', 'export const composeB = (input: any) => createB(input)'),
    ]
    const why = 'what the daemon does when this step fails'
    expect(registerErrors({ 'a.ts': why }, units)).toEqual([])
    expect(registerErrors({ 'a.ts': why, 'gone.ts': why }, units)).toEqual([
      'gone.ts: no such file',
    ])
    expect(registerErrors({ 'a.ts': 'the start' }, units)).toEqual([
      'a.ts: does not say what it decides',
    ])
    expect(registerErrors({ 'b.ts': why }, units)).toEqual(['b.ts: only assembles'])
  })

  test('the decision about repository designs that stood in the daemon’s assembly until 2026-12-24', () => {
    const live = FOLDER.find(({ path }) => path === BOOTSTRAP + 'daemonApplication.ts')!
    const planted = sourceUnit(
      live.path,
      `${live.text}
export const composeDesignHandoffs = (graph: any, access: any) => ({
  designTargets: async (actor: any, repoId: string, term: string) => {
    if (
      !actor.permissions.has('digital-employees:read') ||
      !actor.permissions.has('development-missions:interact')
    )
      return []
    return graph.queries.repositoryDesigns(repoId, term, (caseId: string) =>
      access.authorize(actor, caseId, true).then(
        () => true,
        () => false,
      ),
    )
  },
})
`,
    )
    expect(isWiringFile(planted.path)).toBe(true)
    expect(assemblyFindings(live.source)).toEqual([])
    expect(assemblyFindings(planted.source).map(({ rule }) => rule)).toEqual(['branch', 'try'])
    expect(moduleWorkFindings(planted.source).map(({ rule }) => rule)).toEqual([
      'permissions',
      'permissions',
    ])
  })
})

const FILE = BOOTSTRAP + 'daemonStart.ts'
const FROM_MODULE = "import { createA } from '@/modules/a/composition'\n"

describe('what the program may not contain', () => {
  const rulesOf = (body: string): string[] =>
    programFindings(sourceUnit(FILE, body).source).map(({ rule }) => rule)

  test('storage, processes and codecs', () => {
    for (const [body, rule] of [
      ["import { eq } from 'drizzle-orm'", 'import:drizzle-orm'],
      ["const load = () => import('node:fs/promises')", 'import:node:fs/promises'],
      ["const run = () => Bun.spawn(['true'])", 'call:Bun.spawn'],
      ["import { z } from 'zod'", 'codec'],
      ['const read = (text: string) => JSON.parse(text)', 'codec'],
    ] as const)
      expect([body, rulesOf(body)]).toEqual([body, [rule]])
  })

  test('a function given to a module that decides, however it is given', () => {
    for (const body of [
      'createA({ run: (request: any) => (request.id === undefined ? null : 1) })',
      'createA({ ports: { run(request: any) { if (request.id === undefined) return null; return 1 } } })',
      'const a = createA(); a.start()\ncreateA().start((request: any) => request.known && request.id)',
      'await createA([{ run: (actor: any) => actor.admin || actor.known }])',
      "await runDaemonStartupWithLease(lock, async () => { createA({ ready: (state: any) => (state.kind === 'x' ? 1 : 2) }) })",
      // named first, and given by its name
      'const run = (request: any) => (request.known ? 1 : 2)\ncreateA({ run })\ncreateA(run)',
      'function run(request: any) { if (request.known) return 1; return 2 }\nconst ports = Object.freeze({ run })\ncreateA({ ports })',
      // given to the part once it is made, and to a part of that part
      'const a = createA()\na.start((request: any) => (request.known ? 1 : 2))',
      'const a = await createA({})\nconst b = a.part()\nb.start((request: any) => (request.known ? 1 : 2))',
    ])
      expect([body, rulesOf(FROM_MODULE + body)]).toEqual([body, ['decides-for-a-module']])
    for (const taken of [
      "const { createA } = await import('@/modules/a/composition')\n",
      "import * as a from '@/modules/a/composition'\nconst createA = a.createA\na.",
      "import { createA } from '../modules/a/composition'\n",
      "import { createA } from '@/modules/a/composition'\nnew ",
    ])
      expect(rulesOf(taken + 'createA({ run: (r: any) => (r.id === 1 ? 1 : 2) })')).toEqual([
        'decides-for-a-module',
      ])
  })

  test('what the program decides itself, and what it only hands on, stays allowed', () => {
    for (const body of [
      // which part to hand on, and whether to
      'if (state.running) createA({ part: state.kind === 1 ? one : two })',
      'createA({ run: (request: any) => other.run(request) })',
      // a function of the program’s own
      'const step = (state: any) => (state.failed ? stop() : go())\nlocal((state: any) => (state.failed ? stop() : go()))',
      // the start itself: it runs under the lock
      "import { runDaemonStartupWithLease } from '@/modules/system-operations/composition/daemonStartupLease'\nawait runDaemonStartupWithLease(lock, async () => { if (state.refused) return; for (const check of checks) await check() })",
      'try { await createA().start() } catch (error) { if (error instanceof Error) throw error }',
      // a value worked out before it is given
      'const part = state.failed ? one : two\ncreateA({ part, at: state.at })',
    ])
      expect([body, rulesOf(FROM_MODULE + body)]).toEqual([body, []])
  })

  test('a switch or a setting nobody registered', () => {
    const environment = (body: string) => environmentReads(sourceUnit(FILE, body).source)
    for (const body of [
      'if (process.env.NEW_SWITCH === "1") start()',
      'const level = process.env["NEW_SWITCH"]',
      'const { NEW_SWITCH } = process.env',
      'const env = process.env\nstart(env.NEW_SWITCH)',
      'export function start(env = process.env) { return env.NEW_SWITCH }',
      'start(Bun.env.NEW_SWITCH)',
      "start(process['env'].NEW_SWITCH)",
      'const { env } = process\nstart(env.NEW_SWITCH)',
      "import { env as all } from 'node:process'\nstart(all.NEW_SWITCH)",
      "if ('NEW_SWITCH' in process.env) start()",
      "if (Object.hasOwn(process.env, 'NEW_SWITCH')) start()",
    ])
      expect([body, environment(body)]).toEqual([body, ['NEW_SWITCH']])
    expect(environment('start(process.env[name])')).toEqual(['[name]'])
    expect(environment('start({ env: process.env })')).toEqual([])

    const settings = (body: string) => decidingSettings(sourceUnit(FILE, body).source)
    for (const body of [
      "if (config.theme === 'dark') start()",
      "start(config.theme ?? 'dark')",
      'start(launch.theme ?? nextConfig.theme)',
      'start(config.theme ? one : two)',
      'const { theme } = config\nif (theme) start()',
      'const { theme: chosen } = input.config\nstart(chosen ?? 1)',
      'const theme = config.theme\nwhile (theme) start()',
      'start(ready && config.theme)',
      "start(config['theme'] ?? 1)",
      "const dark = config.theme === 'dark'\nif (dark) start()",
      'do { step() } while (config.theme)',
      'for (; config.theme; ) step()',
      'config.theme ??= 1',
    ])
      expect([body, settings(body)]).toEqual([body, ['theme']])
    expect(settings('start({ theme: config.theme })\nconst theme = config.theme')).toEqual([])
  })
})

test('what nothing in bootstrap/ may contain', () => {
  const rulesOf = (body: string): string[] =>
    moduleWorkFindings(sourceUnit(FILE, body).source).map(({ rule }) => rule)
  for (const [body, rules] of [
    ["const text = 'SELECT 1 FROM sqlite_schema'", ['sql']],
    ['const text = `select id from ${table} where id = ${id}`', ['sql']],
    ["const text = 'ALTER TABLE tasks ADD COLUMN x'", ['sql']],
    ['db.query(statement)', ['database-call']],
    ['runtime.providerPool().unsafe(statement)', ['database-call', 'database-call']],
    ["import { NotFoundError } from '@/platform/errors/domainErrors'", ['domain-error']],
    ["import * as errors from '@/platform/errors/domainErrors'", ['domain-error']],
    ["actor.permissions.has('a:read')", ['permissions']],
    ['const { permissions } = actor', ['permissions']],
    ["actor['permissions']", ['permissions']],
  ] as const)
    expect([body, rulesOf(body)]).toEqual([body, [...rules]])
  for (const body of [
    "import type { DomainError } from '@/platform/errors/domainErrors'",
    "log.info('update the installation, then select a database')",
    'const query = input.query',
  ])
    expect([body, rulesOf(body)]).toEqual([body, []])
})
