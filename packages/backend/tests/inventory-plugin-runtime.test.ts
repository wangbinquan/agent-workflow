// RFC-029: real-runtime tests for aw-inventory-dump.mjs.
//
// Background: every other inventory test in this RFC mocks one layer *above*
// the plugin (mock-opencode writes inventory.json itself; the framework reads
// it). That left a gap big enough to ship a bug — `client.app.skills()`
// missing on the v1 SDK — through every layer. These tests close that gap
// by:
//
//   1. dynamic-importing the actual `.mjs` file the framework copies into
//      runDir,
//   2. constructing a `PluginInput` whose `client` matches one of the
//      observed opencode SDK shapes (v1 with no `skills()`, v2 with both,
//      missing `app`/`mcp` namespaces, broken methods, …),
//   3. calling `server(input)` and exercising the resulting `Hooks` exactly
//      the way opencode's plugin/index.ts:101 does at boot time,
//   4. asserting the JSON the plugin wrote to `OPENCODE_AW_INVENTORY_OUT`.
//
// If a future SDK change removes a method or renames a field, the matching
// case fails here loudly — before users see "清单插件内部报错" in the UI.
//
// RFC-735: the field mapping used to be asserted on a TypeScript twin that no
// production file read, with a text comparison keeping the two alike. Those
// cases run on the file itself now (CASE 11), and the checks on its text that
// are left are CASE 12.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

const PLUGIN_PATH = resolve(
  import.meta.dir,
  '..',
  'src',
  'modules',
  'runtime-management',
  'infrastructure',
  'drivers',
  'opencode',
  'plugin',
  'aw-inventory-dump.mjs',
)

interface PluginModule {
  id: string
  server: (input: unknown) => Promise<{
    config?: (cfg: unknown) => Promise<void>
    'chat.message'?: () => Promise<void>
  }>
}

/**
 * Force a fresh import every test so module-level state (`dumped` flag,
 * `pluginsCache`) starts clean.
 */
async function loadPlugin(): Promise<PluginModule> {
  // cache-busting query keeps each test isolated.
  const url = `${PLUGIN_PATH}?t=${process.hrtime.bigint()}`
  const mod = (await import(url)) as { default: PluginModule }
  return mod.default
}

/** Wait for the queueMicrotask + dump() roundtrip to land. */
async function flushMicrotasks(): Promise<void> {
  // 4 macrotask round-trips is more than enough for Promise.allSettled
  // chains seeded inside a microtask to settle.
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 1))
  }
}

let tmpDir: string
let outPath: string
let prevOut: string | undefined

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'aw-inv-plugin-rt-'))
  outPath = join(tmpDir, 'inventory.json')
  prevOut = process.env.OPENCODE_AW_INVENTORY_OUT
  scopedEnv.set('OPENCODE_AW_INVENTORY_OUT', outPath)
})

afterEach(() => {
  if (prevOut === undefined) scopedEnv.unset('OPENCODE_AW_INVENTORY_OUT')
  else scopedEnv.set('OPENCODE_AW_INVENTORY_OUT', prevOut)
  rmSync(tmpDir, { recursive: true, force: true })
})

interface Snapshot {
  captured: boolean
  schemaVersion?: number
  capturedAt?: number
  agents?: Array<{
    name: string
    mode: string
    modelProviderId: string | null
    modelId: string | null
    source: string
  }>
  skills?: Array<{
    name: string
    source: string
    path: string | null
    description: string | null
  }>
  mcps?: Array<{ name: string; type: string; status: string; hint: string | null }>
  plugins?: Array<{ specifier: string; source: string }>
  reason?: string
  message?: string | null
}

function readSnapshot(): Snapshot {
  return JSON.parse(readFileSync(outPath, 'utf-8')) as Snapshot
}

/**
 * Like readSnapshot(), but polls until the file at `path` is present and
 * parseable (or a real timeout elapses). The plugin dumps fire-and-forget
 * inside a queueMicrotask, and Bun.write's mkdir-p + flush can outlast the
 * fixed flushMicrotasks() delay on macOS APFS — a single immediate read then
 * races a truncated file (JSON "Unexpected EOF"), which flaked CI on the
 * no-such-dir case. Polling returns the instant the write lands and fails
 * loudly only after the timeout.
 */
async function readSnapshotAt(path: string, timeoutMs = 2000): Promise<Snapshot> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      return JSON.parse(readFileSync(path, 'utf-8')) as Snapshot
    } catch (err) {
      if (Date.now() >= deadline) throw err
      await new Promise((r) => setTimeout(r, 5))
    }
  }
}

// -------------------------------------------------------------------------
// Fixture builders — each shape mirrors a real opencode SDK state.
// -------------------------------------------------------------------------

const RAW_AGENT_V1 = {
  name: 'reviewer',
  mode: 'primary',
  model: { providerID: 'anthropic', modelID: 'claude-opus-4-7' },
  source: { type: 'inline' },
  permission: { edit: 'deny', bash: 'deny' },
}

const RAW_SKILL = {
  name: 'foo',
  description: 'a skill',
  source: { type: 'managed', path: '/x/foo' },
}

const RAW_MCP_MAP = {
  memcache: { config: { type: 'local' }, status: 'connected' },
  github: { config: { type: 'remote' }, status: 'needs_auth', error: 'token missing' },
}

const RAW_PLUGIN_ORIGINS = [
  { spec: 'file:///plug-a.mjs', source: 'inline' },
  { spec: ['file:///plug-b.mjs', { token: 'x' }], source: 'global' },
]

/** v1 SDK: `app.agents()` + `app._client.get({url:'/skill'})` + `mcp.status()`. */
function makeV1Client(opts: { failSkillsRoute?: boolean } = {}) {
  return {
    client: {
      app: {
        agents: () => Promise.resolve({ data: [RAW_AGENT_V1] }),
        // intentionally NO `skills` — v1 SDK shape.
        _client: {
          get: ({ url }: { url: string }) => {
            if (url === '/skill') {
              if (opts.failSkillsRoute) return Promise.reject(new Error('404 not found'))
              return Promise.resolve({ data: [RAW_SKILL] })
            }
            return Promise.reject(new Error('unknown url ' + url))
          },
        },
      },
      mcp: { status: () => Promise.resolve({ data: RAW_MCP_MAP }) },
    },
  }
}

/** v2 SDK: native `app.skills()`. */
function makeV2Client() {
  return {
    client: {
      app: {
        agents: () => Promise.resolve({ data: [RAW_AGENT_V1] }),
        skills: () => Promise.resolve({ data: [RAW_SKILL] }),
      },
      mcp: { status: () => Promise.resolve({ data: RAW_MCP_MAP }) },
    },
  }
}

// -------------------------------------------------------------------------
// CASE 1: v1 SDK shape — must use `_client.get('/skill')` fallback.
// -------------------------------------------------------------------------

describe('aw-inventory-dump runtime: v1 opencode SDK (no app.skills method)', () => {
  test('writes captured:true with skills resolved via /skill HTTP fallback', async () => {
    const plugin = await loadPlugin()
    await plugin.server(makeV1Client())
    await flushMicrotasks()
    const snap = readSnapshot()
    expect(snap.captured).toBe(true)
    expect(snap.agents).toHaveLength(1)
    expect(snap.agents?.[0]?.name).toBe('reviewer')
    expect(snap.skills).toHaveLength(1)
    expect(snap.skills?.[0]?.name).toBe('foo')
    expect(snap.skills?.[0]?.path).toBe('/x/foo')
    expect(snap.mcps).toHaveLength(2)
  })

  test('failing /skill route degrades skills to [] without flipping captured:false', async () => {
    const plugin = await loadPlugin()
    await plugin.server(makeV1Client({ failSkillsRoute: true }))
    await flushMicrotasks()
    const snap = readSnapshot()
    expect(snap.captured).toBe(true)
    expect(snap.skills).toEqual([])
    // agents + mcps still landed.
    expect(snap.agents).toHaveLength(1)
    expect(snap.mcps).toHaveLength(2)
  })
})

// -------------------------------------------------------------------------
// CASE 2: v2 SDK shape — native skills().
// -------------------------------------------------------------------------

describe('aw-inventory-dump runtime: v2 opencode SDK (native app.skills)', () => {
  test('writes captured:true with skills resolved via native method', async () => {
    const plugin = await loadPlugin()
    await plugin.server(makeV2Client())
    await flushMicrotasks()
    const snap = readSnapshot()
    expect(snap.captured).toBe(true)
    expect(snap.skills?.[0]?.name).toBe('foo')
  })
})

// -------------------------------------------------------------------------
// CASE 3: each individual SDK method failing must degrade just *that* slice.
// -------------------------------------------------------------------------

describe('aw-inventory-dump runtime: per-method failure degrades only that section', () => {
  test('agents() rejects → agents:[], skills + mcps intact', async () => {
    const plugin = await loadPlugin()
    await plugin.server({
      client: {
        app: {
          agents: () => Promise.reject(new Error('rpc fail')),
          skills: () => Promise.resolve({ data: [RAW_SKILL] }),
        },
        mcp: { status: () => Promise.resolve({ data: RAW_MCP_MAP }) },
      },
    })
    await flushMicrotasks()
    const snap = readSnapshot()
    expect(snap.captured).toBe(true)
    expect(snap.agents).toEqual([])
    expect(snap.skills).toHaveLength(1)
    expect(snap.mcps).toHaveLength(2)
  })

  test('skills() rejects (no fallback wired) → skills:[], rest intact', async () => {
    const plugin = await loadPlugin()
    await plugin.server({
      client: {
        app: {
          agents: () => Promise.resolve({ data: [RAW_AGENT_V1] }),
          skills: () => Promise.reject(new Error('skills broke')),
        },
        mcp: { status: () => Promise.resolve({ data: RAW_MCP_MAP }) },
      },
    })
    await flushMicrotasks()
    const snap = readSnapshot()
    expect(snap.captured).toBe(true)
    expect(snap.skills).toEqual([])
    expect(snap.agents).toHaveLength(1)
    expect(snap.mcps).toHaveLength(2)
  })

  test('mcp.status() rejects → mcps:[], rest intact', async () => {
    const plugin = await loadPlugin()
    await plugin.server({
      client: {
        app: {
          agents: () => Promise.resolve({ data: [RAW_AGENT_V1] }),
          skills: () => Promise.resolve({ data: [RAW_SKILL] }),
        },
        mcp: { status: () => Promise.reject(new Error('mcp pool down')) },
      },
    })
    await flushMicrotasks()
    const snap = readSnapshot()
    expect(snap.captured).toBe(true)
    expect(snap.mcps).toEqual([])
    expect(snap.agents).toHaveLength(1)
    expect(snap.skills).toHaveLength(1)
  })

  test('all three reject → captured:true with everything empty (NOT dump-plugin-internal-error)', async () => {
    const plugin = await loadPlugin()
    await plugin.server({
      client: {
        app: {
          agents: () => Promise.reject(new Error('a')),
          skills: () => Promise.reject(new Error('b')),
        },
        mcp: { status: () => Promise.reject(new Error('c')) },
      },
    })
    await flushMicrotasks()
    const snap = readSnapshot()
    expect(snap.captured).toBe(true)
    expect(snap.agents).toEqual([])
    expect(snap.skills).toEqual([])
    expect(snap.mcps).toEqual([])
  })
})

// -------------------------------------------------------------------------
// CASE 4: namespace missing entirely (defensive against future SDK pruning).
// -------------------------------------------------------------------------

describe('aw-inventory-dump runtime: missing SDK namespaces', () => {
  test('client.app undefined → agents + skills both [] but mcps still landed', async () => {
    const plugin = await loadPlugin()
    await plugin.server({
      client: {
        mcp: { status: () => Promise.resolve({ data: RAW_MCP_MAP }) },
      },
    })
    await flushMicrotasks()
    const snap = readSnapshot()
    expect(snap.captured).toBe(true)
    expect(snap.agents).toEqual([])
    expect(snap.skills).toEqual([])
    expect(snap.mcps).toHaveLength(2)
  })

  test('client.mcp undefined → mcps:[] but agents + skills still landed', async () => {
    const plugin = await loadPlugin()
    await plugin.server({
      client: {
        app: {
          agents: () => Promise.resolve({ data: [RAW_AGENT_V1] }),
          skills: () => Promise.resolve({ data: [RAW_SKILL] }),
        },
      },
    })
    await flushMicrotasks()
    const snap = readSnapshot()
    expect(snap.captured).toBe(true)
    expect(snap.mcps).toEqual([])
    expect(snap.agents).toHaveLength(1)
    expect(snap.skills).toHaveLength(1)
  })

  test('client undefined entirely → captured:true with all sections empty', async () => {
    const plugin = await loadPlugin()
    await plugin.server({ client: undefined })
    await flushMicrotasks()
    const snap = readSnapshot()
    expect(snap.captured).toBe(true)
    expect(snap.agents).toEqual([])
    expect(snap.skills).toEqual([])
    expect(snap.mcps).toEqual([])
  })
})

// -------------------------------------------------------------------------
// CASE 5: malformed/strange SDK return shapes.
// -------------------------------------------------------------------------

describe('aw-inventory-dump runtime: malformed SDK responses', () => {
  test('agents() resolves with null data → agents:[]', async () => {
    const plugin = await loadPlugin()
    await plugin.server({
      client: {
        app: {
          agents: () => Promise.resolve({ data: null }),
          skills: () => Promise.resolve({ data: [RAW_SKILL] }),
        },
        mcp: { status: () => Promise.resolve({ data: RAW_MCP_MAP }) },
      },
    })
    await flushMicrotasks()
    const snap = readSnapshot()
    expect(snap.captured).toBe(true)
    expect(snap.agents).toEqual([])
  })

  test('skills() resolves with non-array → skills:[]', async () => {
    const plugin = await loadPlugin()
    await plugin.server({
      client: {
        app: {
          agents: () => Promise.resolve({ data: [RAW_AGENT_V1] }),
          skills: () => Promise.resolve({ data: { 'not-an-array': true } }),
        },
        mcp: { status: () => Promise.resolve({ data: RAW_MCP_MAP }) },
      },
    })
    await flushMicrotasks()
    const snap = readSnapshot()
    expect(snap.captured).toBe(true)
    expect(snap.skills).toEqual([])
  })

  test('mcp.status() resolves with non-object → mcps:[]', async () => {
    const plugin = await loadPlugin()
    await plugin.server({
      client: {
        app: {
          agents: () => Promise.resolve({ data: [RAW_AGENT_V1] }),
          skills: () => Promise.resolve({ data: [RAW_SKILL] }),
        },
        mcp: { status: () => Promise.resolve({ data: 'oops' }) },
      },
    })
    await flushMicrotasks()
    const snap = readSnapshot()
    expect(snap.captured).toBe(true)
    expect(snap.mcps).toEqual([])
  })

  test('mcp.status() data is undefined → mcps:[]', async () => {
    const plugin = await loadPlugin()
    await plugin.server({
      client: {
        app: {
          agents: () => Promise.resolve({ data: [RAW_AGENT_V1] }),
          skills: () => Promise.resolve({ data: [] }),
        },
        mcp: { status: () => Promise.resolve({ data: undefined }) },
      },
    })
    await flushMicrotasks()
    const snap = readSnapshot()
    expect(snap.captured).toBe(true)
    expect(snap.mcps).toEqual([])
  })
})

// -------------------------------------------------------------------------
// CASE 6: hooks contract — config(cfg) and chat.message integration.
// -------------------------------------------------------------------------

describe('aw-inventory-dump runtime: hooks integration', () => {
  test('hooks expose `config` + `chat.message` callbacks', async () => {
    const plugin = await loadPlugin()
    const hooks = await plugin.server(makeV2Client())
    expect(typeof hooks.config).toBe('function')
    expect(typeof hooks['chat.message']).toBe('function')
  })

  test('first dump before config(cfg) → plugins:[]; chat.message re-dumps with cached plugin_origins', async () => {
    const plugin = await loadPlugin()
    const hooks = await plugin.server(makeV2Client())
    await flushMicrotasks()
    // initial microtask dump: plugins not yet captured.
    let snap = readSnapshot()
    expect(snap.plugins).toEqual([])
    // config hook arrives — plugin caches origins, then chat.message
    // triggers a re-dump (idempotency aware: re-dump only when pluginsCache
    // is non-empty).
    await hooks.config?.({ plugin_origins: RAW_PLUGIN_ORIGINS })
    await hooks['chat.message']?.()
    await flushMicrotasks()
    snap = readSnapshot()
    expect(snap.plugins).toHaveLength(2)
    expect(snap.plugins?.[0]?.specifier).toBe('file:///plug-a.mjs')
    // tuple-form spec must resolve to its first element (the string spec).
    expect(snap.plugins?.[1]?.specifier).toBe('file:///plug-b.mjs')
  })

  test('config hook with missing plugin_origins → plugins:[] (no throw)', async () => {
    const plugin = await loadPlugin()
    const hooks = await plugin.server(makeV2Client())
    await flushMicrotasks()
    // Pass a malformed cfg — must not throw.
    await hooks.config?.({})
    await hooks.config?.({ plugin_origins: null })
    // re-dump path requires non-empty origins, so file content from the
    // initial microtask dump is what we see.
    const snap = readSnapshot()
    expect(snap.captured).toBe(true)
    expect(snap.plugins).toEqual([])
  })

  test('chat.message called twice with no cached plugins → does not re-dump (idempotent)', async () => {
    const plugin = await loadPlugin()
    const hooks = await plugin.server(makeV2Client())
    await flushMicrotasks()
    const firstSnap = readSnapshot()
    // delete file; ensure chat.message with pluginsCache=[] doesn't recreate
    // it (we want the "dumped=true" guard to stick).
    rmSync(outPath)
    await hooks['chat.message']?.()
    await hooks['chat.message']?.()
    await flushMicrotasks()
    let exists = true
    try {
      readFileSync(outPath)
    } catch {
      exists = false
    }
    expect(exists).toBe(false)
    expect(firstSnap.captured).toBe(true)
  })
})

// -------------------------------------------------------------------------
// CASE 7: env-var guard (OPENCODE_AW_INVENTORY_OUT).
// -------------------------------------------------------------------------

describe('aw-inventory-dump runtime: OPENCODE_AW_INVENTORY_OUT guard', () => {
  test('env unset → server() resolves without writing a file (graceful no-op)', async () => {
    scopedEnv.unset('OPENCODE_AW_INVENTORY_OUT')
    const plugin = await loadPlugin()
    await plugin.server(makeV2Client())
    await flushMicrotasks()
    let exists = true
    try {
      readFileSync(outPath)
    } catch {
      exists = false
    }
    expect(exists).toBe(false)
  })

  test('env empty string → server() does not write', async () => {
    scopedEnv.set('OPENCODE_AW_INVENTORY_OUT', '')
    const plugin = await loadPlugin()
    await plugin.server(makeV2Client())
    await flushMicrotasks()
    let exists = true
    try {
      readFileSync(outPath)
    } catch {
      exists = false
    }
    expect(exists).toBe(false)
  })
})

// -------------------------------------------------------------------------
// CASE 8: dump-plugin-internal-error fallback path
// (triggered when the OUTER try ever throws — typically a write failure).
// -------------------------------------------------------------------------

describe('aw-inventory-dump runtime: dump-plugin-internal-error path', () => {
  test('write to a non-existent parent dir succeeds via Bun.write mkdir-p (regression lock)', async () => {
    // Bun.write transparently creates missing parent directories. We
    // therefore can't synthesize a "write fails" path on a normal fs from
    // userland. Instead, lock this friendly behavior: even when OUT points
    // at a nested non-existent dir, the plugin still produces a captured:true
    // snapshot rather than crashing opencode. If a future Bun version drops
    // mkdir-p semantics this fails loudly so the framework adds its own
    // mkdir.
    const nested = join(tmpDir, 'no-such-dir', 'inventory.json')
    scopedEnv.set('OPENCODE_AW_INVENTORY_OUT', nested)
    const plugin = await loadPlugin()
    await plugin.server(makeV2Client())
    // The plugin dumps fire-and-forget; on macOS APFS the mkdir-p + write can
    // outlast a fixed flushMicrotasks() delay, so a single immediate read
    // raced a truncated file → JSON "Unexpected EOF" (macOS-only CI flake).
    // Poll until the write lands instead of guessing a delay.
    const snap = await readSnapshotAt(nested)
    expect(snap.captured).toBe(true)
  })

  test('fallback stub format is parseable by the framework reader contract', async () => {
    // We can't easily make Bun.write throw on the happy path, but we can
    // verify the *stub* JSON the plugin would write satisfies the contract.
    // The plugin source contains the literal stub object — assert the keys
    // line up with what shared/inventory.ts expects.
    const src = readFileSync(PLUGIN_PATH, 'utf-8')
    expect(src).toContain("reason: 'dump-plugin-internal-error'")
    expect(src).toContain('captured: false')
    expect(src).toContain('message:')
  })
})

// -------------------------------------------------------------------------
// CASE 9: PluginModule export shape — keeps the plugin loadable.
// -------------------------------------------------------------------------

describe('aw-inventory-dump runtime: module export shape', () => {
  test('default export is a PluginModule with id + server', async () => {
    const plugin = await loadPlugin()
    expect(plugin.id).toBe('aw-inventory-dump')
    expect(typeof plugin.server).toBe('function')
  })

  test('server() returns Hooks even when input is wildly malformed', async () => {
    const plugin = await loadPlugin()
    // No `client`, no anything.
    const hooks = await plugin.server({})
    expect(typeof hooks).toBe('object')
    expect(typeof hooks.config).toBe('function')
    expect(typeof hooks['chat.message']).toBe('function')
  })
})

// -------------------------------------------------------------------------
// CASE 10: real opencode SDK field mapping locks (regression for the
// initial RFC-029 bug where modelProviderID / source.type weren't being
// projected correctly).
// -------------------------------------------------------------------------

describe('aw-inventory-dump runtime: opencode SDK field mapping', () => {
  test('agent.source.type maps through (project)', async () => {
    const plugin = await loadPlugin()
    await plugin.server({
      client: {
        app: {
          agents: () =>
            Promise.resolve({
              data: [
                {
                  name: 'rw',
                  mode: 'primary',
                  permission: { edit: 'deny', bash: 'allow' },
                  source: { type: 'project' },
                },
              ],
            }),
          skills: () => Promise.resolve({ data: [] }),
        },
        mcp: { status: () => Promise.resolve({ data: {} }) },
      },
    })
    await flushMicrotasks()
    const snap = readSnapshot()
    expect(snap.agents?.[0]?.source).toBe('project')
  })

  test('mcp Status with `error` field surfaces as `hint`', async () => {
    const plugin = await loadPlugin()
    await plugin.server({
      client: {
        app: {
          agents: () => Promise.resolve({ data: [] }),
          skills: () => Promise.resolve({ data: [] }),
        },
        mcp: {
          status: () =>
            Promise.resolve({
              data: {
                broken: {
                  config: { type: 'remote' },
                  status: 'failed',
                  error: 'connection refused',
                },
              },
            }),
        },
      },
    })
    await flushMicrotasks()
    const snap = readSnapshot()
    expect(snap.mcps?.[0]?.hint).toBe('connection refused')
    expect(snap.mcps?.[0]?.status).toBe('failed')
  })
})

// -------------------------------------------------------------------------
// CASE 11: the whole record each raw response becomes — every field, what
// stands in for a missing one, and the shapes a plugin spec can take.
// -------------------------------------------------------------------------

/** What the plugin writes for these raw responses; `origins` reach it through the config hook, like in opencode. */
async function snapshotOf(raw: {
  agents?: readonly unknown[]
  skills?: readonly unknown[]
  mcps?: Readonly<Record<string, unknown>>
  origins?: readonly unknown[]
}): Promise<Snapshot> {
  const plugin = await loadPlugin()
  const hooks = await plugin.server({
    client: {
      app: {
        agents: () => Promise.resolve({ data: raw.agents ?? [] }),
        skills: () => Promise.resolve({ data: raw.skills ?? [] }),
      },
      mcp: { status: () => Promise.resolve({ data: raw.mcps ?? {} }) },
    },
  })
  // The first dump is fire-and-forget: wait for its file before asking for the second.
  const first = await readSnapshotAt(outPath)
  if (raw.origins === undefined) return first
  await hooks.config?.({ plugin_origins: raw.origins })
  await hooks['chat.message']?.()
  return readSnapshot()
}

describe('aw-inventory-dump runtime: the record of each section', () => {
  test('agent: model.providerID / model.modelID and source.type; (unnamed) / unknown / null for missing fields', async () => {
    const snap = await snapshotOf({ agents: [RAW_AGENT_V1, {}] })
    expect(snap.agents).toEqual([
      {
        name: 'reviewer',
        mode: 'primary',
        modelProviderId: 'anthropic',
        modelId: 'claude-opus-4-7',
        source: 'inline',
      },
      {
        name: '(unnamed)',
        mode: 'unknown',
        modelProviderId: null,
        modelId: null,
        source: 'unknown',
      },
    ])
  })

  test('skill: source.type and source.path from the nested source; path and description nullable', async () => {
    const snap = await snapshotOf({ skills: [RAW_SKILL, { name: 's' }] })
    expect(snap.skills).toEqual([
      { name: 'foo', source: 'managed', path: '/x/foo', description: 'a skill' },
      { name: 's', source: 'unknown', path: null, description: null },
    ])
  })

  test('mcp: config.type and status, unknown statuses verbatim; the hint is the error, then the url', async () => {
    const snap = await snapshotOf({
      mcps: {
        memcache: { config: { type: 'local' }, status: 'connected' },
        github: {
          config: { type: 'remote' },
          status: 'needs_auth',
          error: 'token missing',
          url: 'https://github.example/sse',
        },
        jira: { config: { type: 'remote' }, status: 'connected', url: 'https://jira.example' },
        x: { status: 'brand-new' },
      },
    })
    expect(snap.mcps).toEqual([
      { name: 'memcache', type: 'local', status: 'connected', hint: null },
      { name: 'github', type: 'remote', status: 'needs_auth', hint: 'token missing' },
      { name: 'jira', type: 'remote', status: 'connected', hint: 'https://jira.example' },
      { name: 'x', type: 'unknown', status: 'brand-new', hint: null },
    ])
  })

  test('plugin: a string spec as it is, a tuple by its first element, anything else stringified, none → (unknown)', async () => {
    const snap = await snapshotOf({
      origins: [
        { spec: 'file:///tmp/a.mjs', source: 'inline' },
        { spec: ['file:///tmp/b.mjs', { foo: 1 }], source: 'global' },
        { spec: { weird: true }, source: 'project' },
        { source: 'inline' },
      ],
    })
    expect(snap.plugins).toEqual([
      { specifier: 'file:///tmp/a.mjs', source: 'inline' },
      { specifier: 'file:///tmp/b.mjs', source: 'global' },
      { specifier: '{"weird":true}', source: 'project' },
      { specifier: '(unknown)', source: 'inline' },
    ])
  })
})

// -------------------------------------------------------------------------
// CASE 12: the file's text — an opencode child process loads it, so it must
// be one import-free ESM file with the entry and the SDK calls opencode knows.
// -------------------------------------------------------------------------

describe('aw-inventory-dump.mjs source', () => {
  const MJS = readFileSync(PLUGIN_PATH, 'utf-8')

  test('.mjs file is import-free (no node_modules deps survive)', () => {
    // Allow only `node:fs/promises` as the writeFile fallback; anything else
    // is a bug because the file is loaded by an opencode child process.
    const importLines = MJS.split('\n').filter(
      (l) => /^\s*(import|from)\s/.test(l) || /import\(/.test(l),
    )
    for (const line of importLines) {
      const ok =
        /node:fs\/promises/.test(line) || // dynamic fallback
        /^\s*export\b/.test(line) // export default {...}
      if (!ok) {
        throw new Error(`Unexpected import in dump plugin: ${line}`)
      }
    }
  })

  test('exposes default plugin module with `server(input)` entry', () => {
    expect(MJS).toContain('export default {')
    expect(MJS).toContain("id: 'aw-inventory-dump'")
    expect(MJS).toContain('async server(input)')
  })

  test('calls the three required opencode SDK methods (incl. v1 SDK fallback for skills)', () => {
    // agents + mcp.status() are stable across v1/v2 SDK.
    expect(MJS).toContain('input.client.app.agents()')
    expect(MJS).toContain('input.client.mcp.status()')
    // skills lives only on v2 SDK; the v1 SDK that PluginInput.client uses
    // omits it, so the plugin defensively probes `app.skills` AND falls back
    // to the underlying hey-api `_client.get({url:'/skill'})` HTTP route.
    // Both shapes must remain present or skills silently degrade to [] in
    // every install instead of just the absent-SDK-method case.
    expect(MJS).toContain("typeof app.skills === 'function'")
    expect(MJS).toContain("url: '/skill'")
  })

  test('reads OPENCODE_AW_INVENTORY_OUT and writes JSON', () => {
    expect(MJS).toContain('process.env.OPENCODE_AW_INVENTORY_OUT')
    expect(MJS).toContain('JSON.stringify(snapshot)')
  })
})
