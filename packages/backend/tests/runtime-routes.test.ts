// RFC-001 HTTP integration tests for /api/runtime/models (all namespaces).

import { beforeEach, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Hono } from 'hono'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  describeEachProviderHttpApplication,
  type ProviderHttpApplicationScope,
} from './helpers/providerHttpApplicationScope'
import { applyConfigPatch } from '../src/platform/configuration/fileConfiguration'
import { clearOpencodeModelsCache } from '../src/modules/runtime-management/infrastructure/drivers/opencode/models'
import { createRuntime, seedBuiltinRuntimes } from './helpers/runtimeRegistryApplication'
import { runtimeRegistryPersistence } from './helpers/runtimeRegistryPersistence'

const TOKEN = 'a'.repeat(64)

// 三个 describe 共用同一套作用域参数。
const SCOPE_OPTIONS = {
  token: TOKEN,
  opencodeVersion: null,
  dbVersion: 1,
  tempPrefix: 'aw-runtime-',
} as const

interface Harness {
  app: Hono
  db: PersistenceDb
  /** 作用域现建的 app home——本文件把桩二进制也写在它下面，用完随作用域一起删。 */
  tmp: string
  configPath: string
  binaryPath: string
}

// RFC-359 AC-6 —— 配置由作用域在装配时写入（`open({ config })`），app home 也归它；
// 原来自建的那份 config 迁进来之后会被整份绕开。
//
// 顺带纠一个**本来就不成立的对照**：原 `makeHarness` 传了
// `runtimeDiagnosticTestDependencies`，但本文件测的 `/api/runtime/models` 走的是
// `RuntimeRouteDependencies`（`src/routes/runtime.ts`，只有 `configPath` /
// `runtimeRegistry`），**根本不读那个注入口**——它只被 `mountRuntimesRoutes`
// （`/api/runtimes` 那一族）消费。所以那个参数在本文件里一直是空转的。
async function makeHarness(
  scope: ProviderHttpApplicationScope,
  opts: { binary: string },
): Promise<Harness> {
  const opened = await scope.open({ config: { opencodePath: opts.binary } })
  return {
    app: opened.app,
    db: scope.harness.db,
    tmp: opened.appHome,
    configPath: join(opened.appHome, 'config.json'),
    binaryPath: opts.binary,
  }
}

async function req(app: Hono, path: string): Promise<Response> {
  return app.request(path, { headers: { Authorization: `Bearer ${TOKEN}` } })
}

/**
 * RFC-254: the spawnable path for a stub opencode/claude binary. The models route
 * (`opencode models`) and version probe (`opencode --version`) spawn it as argv[0]
 * — one-shot, no streaming. A `#!/bin/sh` file is unspawnable on Windows, so on
 * win32 the path carries a `.cmd` extension (CreateProcess requires it). Callers
 * MUST use this for BOTH writeBinary and opencodePath so `json.binary` round-trips.
 */
function stubBinaryPath(dir: string, name = 'opencode'): string {
  return join(dir, process.platform === 'win32' ? `${name}.cmd` : name)
}

function writeBinary(
  path: string,
  body: {
    versionStdout?: string
    versionExit?: number
    modelsStdout?: string
    modelsExit?: number
    modelsStderr?: string
    recordArgs?: string
  },
): void {
  const {
    // 1.14.25 is a verified-working version at/above MIN_OPENCODE_VERSION —
    // there is no upper bound, see `packages/backend/src/modules/runtime-management/infrastructure/drivers/opencode/util.ts`.
    versionStdout = 'stub-opencode 1.14.25',
    versionExit = 0,
    modelsStdout = '',
    modelsExit = 0,
    modelsStderr = '',
    recordArgs,
  } = body
  if (process.platform === 'win32') {
    // RFC-254: a `#!/bin/sh` stub is unspawnable on Windows. A `.cmd` that
    // sub-spawns `bun run` DOES spawn, but its grandchild's stdout/stderr are not
    // cleanly captured back through cmd.exe (verified on ARM64: empty stdout, lost
    // stderr). A `.cmd` that `type`s DATA FILES emits the exact bytes on its OWN
    // stdout, which Bun.spawn captures cleanly (LF preserved, stderr + exit code
    // intact — verified). Content lives in data files, so there is no batch
    // escaping of model ids / JSON / parens (e.g. "(Claude Code)").
    const verFile = `${path}.ver`
    const modelsFile = `${path}.models`
    writeFileSync(verFile, `${versionStdout}\n`) // matches printf '%s\n'
    writeFileSync(modelsFile, modelsStdout) // matches printf '%s' (no trailing NL)
    const lines = ['@echo off']
    if (recordArgs) lines.push(`echo %* >> "${recordArgs}"`)
    lines.push(`if "%1"=="--version" ( type "${verFile}" & exit /b ${versionExit} )`)
    lines.push(`if "%1"=="-v" ( type "${verFile}" & exit /b ${versionExit} )`)
    let modelsBranch = `type "${modelsFile}"`
    if (modelsStderr) {
      const errFile = `${path}.err`
      writeFileSync(errFile, modelsStderr)
      modelsBranch += ` & type "${errFile}" 1>&2`
    }
    lines.push(`if "%1"=="models" ( ${modelsBranch} & exit /b ${modelsExit} )`)
    lines.push('echo unknown subcommand: %* 1>&2 & exit /b 99')
    writeFileSync(path, `${lines.join('\r\n')}\r\n`)
    return
  }
  const versionStdoutEscaped = versionStdout.replace(/'/g, `'\\''`)
  const modelsStdoutEscaped = modelsStdout.replace(/'/g, `'\\''`)
  const modelsStderrEscaped = modelsStderr.replace(/'/g, `'\\''`)
  const record = recordArgs ? `echo "$@" >> '${recordArgs}'\n` : ''
  const script = `#!/bin/sh
${record}case "$1" in
  --version|-v)
    printf '%s\\n' '${versionStdoutEscaped}'
    exit ${versionExit}
    ;;
  models)
    printf '%s' '${modelsStdoutEscaped}'
    if [ -n '${modelsStderrEscaped}' ]; then printf '%s' '${modelsStderrEscaped}' >&2; fi
    exit ${modelsExit}
    ;;
  *)
    echo "unknown subcommand: $*" >&2
    exit 99
    ;;
esac
`
  writeFileSync(path, script)
  chmodSync(path, 0o755)
}

// NOTE (RFC-135): the legacy GET /api/runtime/opencode probe endpoint was
// removed with its last consumer (the homepage hero now reads
// /api/runtimes/status — see rfc135-runtimes-status.test.ts). Its probe
// semantics (missing binary, min-version gate for the daemon, no version
// ceiling) stay locked at the util layer in opencode-version.test.ts.

describeEachProviderHttpApplication('GET /api/runtime/models', SCOPE_OPTIONS, (scope) => {
  let h: Harness

  beforeEach(async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aw-runtime-bin-'))
    const bin = stubBinaryPath(tmp)
    writeBinary(bin, {
      modelsStdout: [
        'anthropic/claude-sonnet-4-6',
        '{',
        '  "name": "Claude Sonnet 4.6"',
        '}',
        'openai/gpt-5',
      ].join('\n'),
    })
    h = await makeHarness(scope, { binary: bin })
    clearOpencodeModelsCache()
  })

  test('first call returns parsed list with cached=false', async () => {
    const res = await req(h.app, '/api/runtime/models')
    expect(res.status).toBe(200)
    const json = (await res.json()) as Record<string, unknown>
    expect(json.cached).toBe(false)
    expect(json.binary).toBe(h.binaryPath)
    expect(json.models).toEqual([
      {
        id: 'anthropic/claude-sonnet-4-6',
        provider: 'anthropic',
        modelID: 'claude-sonnet-4-6',
        name: 'Claude Sonnet 4.6',
      },
      { id: 'openai/gpt-5', provider: 'openai', modelID: 'gpt-5' },
    ])
  })

  test('production admits an administrator-selected executable without a vendor allowlist', async () => {
    // 原来这里另建一个「不带测试注入口」的应用当作生产形态。按源码对账，本路由的依赖
    // 是 `RuntimeRouteDependencies`（只有 `configPath` / `runtimeRegistry`），**从不读**
    // 那个注入口——所以那个「对照」在行为上一直是同一个应用。判据本身（管理员选定的
    // 可执行文件被接受、没有厂商白名单）照旧成立，这里直接用作用域装配的那一个。
    const res = await req(h.app, '/api/runtime/models')
    expect(res.status).toBe(200)
    expect((await res.json()) as Record<string, unknown>).toMatchObject({
      binary: h.binaryPath,
      cached: false,
    })
  })

  test('second call hits cache', async () => {
    await req(h.app, '/api/runtime/models')
    const res = await req(h.app, '/api/runtime/models')
    const json = (await res.json()) as Record<string, unknown>
    expect(json.cached).toBe(true)
  })

  test('refresh=1 bypasses cache and forwards --refresh', async () => {
    const argsLog = join(h.tmp, 'args.log')
    writeBinary(h.binaryPath, {
      modelsStdout: 'anthropic/foo',
      recordArgs: argsLog,
    })
    await req(h.app, '/api/runtime/models')
    const res = await req(h.app, '/api/runtime/models?refresh=1')
    const json = (await res.json()) as Record<string, unknown>
    expect(json.cached).toBe(false)
    const args = await Bun.file(argsLog).text()
    expect(args).toContain('--refresh')
  })

  test('changing opencodePath invalidates cache', async () => {
    await req(h.app, '/api/runtime/models')
    const otherDir = mkdtempSync(join(tmpdir(), 'aw-runtime-other-'))
    const otherBin = stubBinaryPath(otherDir)
    writeBinary(otherBin, { modelsStdout: 'openai/bar' })
    applyConfigPatch(h.configPath, { opencodePath: otherBin })
    const res = await req(h.app, '/api/runtime/models')
    const json = (await res.json()) as Record<string, unknown>
    expect(json.cached).toBe(false)
    expect(json.binary).toBe(otherBin)
    rmSync(otherDir, { recursive: true, force: true })
  })

  test('returns 502 with error code on non-zero exit', async () => {
    writeBinary(h.binaryPath, { modelsExit: 3, modelsStderr: 'kaboom' })
    const res = await req(h.app, '/api/runtime/models')
    expect(res.status).toBe(502)
    const json = (await res.json()) as Record<string, unknown>
    expect(json.code).toBe('opencode-models-failed')
    expect(String(json.message)).toContain('kaboom')
  })
})

// RFC-111 — claude static model list. (The GET /api/runtime/claude probe was
// removed in RFC-135 along with its opencode sibling — see the note above.)
describeEachProviderHttpApplication(
  'GET /api/runtime/models?runtime=claude (RFC-111)',
  SCOPE_OPTIONS,
  (scope) => {
    let h: Harness
    let claudeBin: string
    beforeEach(async () => {
      // opencode path is a non-empty placeholder (claude routes never invoke it).
      h = await makeHarness(scope, { binary: 'opencode' })
      claudeBin = stubBinaryPath(h.tmp, 'fake-claude')
      writeBinary(claudeBin, { versionStdout: '2.1.193 (Claude Code)' })
      // §5bj：装配之后再改这份 config，路由下一次请求读得到（已实测两个引擎）。
      applyConfigPatch(h.configPath, { claudeCodePath: claudeBin })
    })

    test('models?runtime=claude returns the curated static list (cached)', async () => {
      const res = await req(h.app, '/api/runtime/models?runtime=claude')
      expect(res.status).toBe(200)
      const json = (await res.json()) as {
        models: Array<{ id: string; provider: string }>
        cached: boolean
      }
      expect(json.cached).toBe(true)
      expect(json.models.length).toBeGreaterThan(0)
      expect(json.models.some((m) => m.id === 'opus')).toBe(true)
      expect(json.models.every((m) => m.provider === 'anthropic')).toBe(true)
    })
  },
)

// RFC-114 — /api/runtime/models?runtime=<name> resolves THAT runtime's binary.
describeEachProviderHttpApplication(
  'GET /api/runtime/models?runtime=<name> — runtime-aware binary (RFC-114)',
  SCOPE_OPTIONS,
  (scope) => {
    let h: Harness
    let customBin: string
    beforeEach(async () => {
      const dir = mkdtempSync(join(tmpdir(), 'aw-rt114-default-'))
      const defaultBin = stubBinaryPath(dir)
      writeBinary(defaultBin, { modelsStdout: 'default/d-model' })
      h = await makeHarness(scope, { binary: defaultBin })
      clearOpencodeModelsCache()
      await seedBuiltinRuntimes(runtimeRegistryPersistence(h.db))
      customBin = stubBinaryPath(h.tmp, 'oc-fork')
      writeBinary(customBin, { modelsStdout: 'fork/special' })
      await createRuntime(runtimeRegistryPersistence(h.db), {
        name: 'oc-fork',
        protocol: 'opencode',
        binaryPath: customBin,
      })
    })
    test('?runtime=<custom opencode> lists the custom binary models, not the default (D1)', async () => {
      const res = await req(h.app, '/api/runtime/models?runtime=oc-fork')
      expect(res.status).toBe(200)
      const json = (await res.json()) as Record<string, unknown>
      expect(json.binary).toBe(customBin)
      expect(json.models).toEqual([{ id: 'fork/special', provider: 'fork', modelID: 'special' }])
    })

    test('no ?runtime= still uses the default opencodePath (backward-compat / P2-5)', async () => {
      const res = await req(h.app, '/api/runtime/models')
      const json = (await res.json()) as Record<string, unknown>
      expect(json.binary).toBe(h.binaryPath)
      expect(json.models).toEqual([
        { id: 'default/d-model', provider: 'default', modelID: 'd-model' },
      ])
    })

    test('P1-1: a runtime NAMED "claude" (opencode) is NOT hijacked into the static list', async () => {
      const claudeNamedBin = stubBinaryPath(h.tmp, 'oc-claude')
      writeBinary(claudeNamedBin, { modelsStdout: 'fork/named-claude' })
      await createRuntime(runtimeRegistryPersistence(h.db), {
        name: 'claude',
        protocol: 'opencode',
        binaryPath: claudeNamedBin,
      })
      const res = await req(h.app, '/api/runtime/models?runtime=claude')
      expect(res.status).toBe(200)
      const json = (await res.json()) as Record<string, unknown>
      // its own opencode binary + live list — NOT the static Anthropic list.
      expect(json.binary).toBe(claudeNamedBin)
      expect(json.models).toEqual([
        { id: 'fork/named-claude', provider: 'fork', modelID: 'named-claude' },
      ])
    })

    test('502 carries the runtime name + a redacted message (P2-4)', async () => {
      const failBin = join(h.tmp, 'oc-fail')
      writeBinary(failBin, {
        modelsExit: 4,
        modelsStderr: 'clone https://u:supersecrettoken@github.com/x.git failed',
      })
      await createRuntime(runtimeRegistryPersistence(h.db), {
        name: 'oc-fail',
        protocol: 'opencode',
        binaryPath: failBin,
      })
      const res = await req(h.app, '/api/runtime/models?runtime=oc-fail')
      expect(res.status).toBe(502)
      const json = (await res.json()) as Record<string, unknown>
      expect(json.code).toBe('opencode-models-failed')
      expect(json.runtime).toBe('oc-fail')
      // the git-URL credential is redacted before reaching the client.
      expect(String(json.message)).not.toContain('supersecrettoken')
    })
  },
)
