// RFC-460 — 调用目标选择、运行期引用解析与信封 nonce 出 `services/`（RFC-294 W9-D 第七步）。
//
// 锁四件事：
// ① 旧文件不回来、没有人取旧路径，不再由本文件逐条查（RFC-735）：旧的顶层目录由 `architecture/rfc317-module-boundary.test.ts` 的
//    顶层名单盖住，没有人取的文件由「生产可达」盖住，取一个不存在的文件编译不过。
// ② 调用目标选择与运行期引用解析在后端与 shared 的源码里只有 shared `ref/` 一处定义，shared 入口导出的就是它。
// ③ 信封 nonce 只有 `platform/contracts/envelopeNonce.ts` 一处实现（task-execution 的旧名不在了），仍是 16 位小写 hex、每次不同。
// ④ intent dump 的 seed 文件就是 intent 端口命名的那个形状。
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import * as shared from '@agent-workflow/shared'
import * as callTarget from '../../shared/src/ref/callTarget'
import * as runtimeRef from '../../shared/src/ref/runtime'
import { generateEnvelopeNonce } from '@/platform/contracts/envelopeNonce'
import type {
  IntentSystemAgentRunRequest,
  IntentSystemSeedFile,
} from '@/modules/intent/application/ports/intentSystemAgent'
import { importEdges, sourceUnit } from './architecture/census'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = resolve(import.meta.dir, '..', 'src')
const SHARED_SRC = resolve(REPO_ROOT, 'packages', 'shared', 'src')
const RUNTIME_REF_FUNCTIONS = [
  'agentRefOfNode',
  'resolveNodeAgentRef',
  'fanoutInnerAgentRefKey',
  'agentSkillRef',
  'runtimeIdRef',
  'runtimeRefKey',
] as const

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules') return []
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : /\.[cm]?tsx?$/.test(name) ? [path] : []
  })
}

const slash = (path: string) => path.split('\\').join('/')

function specifiersOf(path: string): string[] {
  const unit = sourceUnit(slash(relative(REPO_ROOT, path)), readFileSync(path, 'utf8'))
  return [...new Set(importEdges(unit).map((edge) => edge.specifier))]
}

describe('RFC-460 —— 两件纯件只在 shared 的 ref/', () => {
  const corpus = [...walk(SRC), ...walk(SHARED_SRC)].map((path) => ({
    path: slash(relative(REPO_ROOT, path)),
    text: readFileSync(path, 'utf8'),
  }))
  const definers = (name: string) =>
    corpus
      .filter((file) => new RegExp(`export\\s+(async\\s+)?function\\s+${name}\\b`).test(file.text))
      .map((file) => file.path)

  test('每个函数在后端与 shared 源码里只有一处定义', () => {
    expect(definers('pickCallTarget')).toEqual(['packages/shared/src/ref/callTarget.ts'])
    for (const name of RUNTIME_REF_FUNCTIONS)
      expect([name, definers(name)]).toEqual([name, ['packages/shared/src/ref/runtime.ts']])
  })

  test('shared 入口导出的就是 ref/ 里那一份', () => {
    expect(shared.pickCallTarget).toBe(callTarget.pickCallTarget)
    for (const name of RUNTIME_REF_FUNCTIONS)
      expect([name, shared[name] === runtimeRef[name]]).toEqual([name, true])
  })

  test('调用目标选择的判据不变：id 缓存只在仍同名时生效，否则同名里最老的 ULID', () => {
    const rows = [
      { id: '01B', name: 'w' },
      { id: '01A', name: 'w' },
      { id: '01C', name: 'renamed' },
    ]
    expect(shared.pickCallTarget({ authoritativeName: 'w', idHint: '01B' }, rows)?.id).toBe('01B')
    expect(shared.pickCallTarget({ authoritativeName: 'w', idHint: '01C' }, rows)?.id).toBe('01A')
    expect(shared.pickCallTarget({ authoritativeName: 'w' }, rows)?.id).toBe('01A')
    expect(shared.pickCallTarget({ authoritativeName: 'missing' }, rows)).toBeUndefined()
  })
})

describe('RFC-460 —— 信封 nonce 只有一处实现', () => {
  test('platform/contracts 定义它，task-execution 的旧名不在了', () => {
    const corpus = walk(SRC).map((path) => ({
      path: slash(relative(SRC, path)),
      text: readFileSync(path, 'utf8'),
    }))
    expect(
      corpus
        .filter((file) => /export\s+function\s+generateEnvelopeNonce\b/.test(file.text))
        .map((file) => file.path),
    ).toEqual(['platform/contracts/envelopeNonce.ts'])
    expect(
      corpus.filter((file) => /function\s+generateNodeRunEnvelopeNonce\b/.test(file.text)),
    ).toEqual([])
  }, 30_000)

  test('仍是 64 位随机的小写 hex，每次不同', () => {
    const a = generateEnvelopeNonce()
    const b = generateEnvelopeNonce()
    expect(a).toMatch(/^[0-9a-f]{16}$/)
    expect(b).toMatch(/^[0-9a-f]{16}$/)
    expect(a).not.toBe(b)
  })
})

describe('RFC-460 —— intent 与 memory 的这几处不再经 services/ 转手', () => {
  test('dump 的 seed 文件就是 intent 端口命名的形状', () => {
    expect(specifiersOf(join(SRC, 'modules/intent/application/dumpBuilder.ts'))).toContain(
      './ports/intentSystemAgent',
    )
    const files: IntentSystemSeedFile[] = [{ path: 'inventory/runtimes.md', content: '' }]
    const request: Pick<IntentSystemAgentRunRequest, 'seedFiles'> = { seedFiles: files }
    expect(request.seedFiles).toBe(files)
  })
})
