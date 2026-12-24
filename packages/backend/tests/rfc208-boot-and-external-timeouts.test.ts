import { readDaemonGraphSource } from './helpers/daemonGraphSource'
// RFC-208 PR-5 —— daemon 侧剩余的无界等待。
//
// 与 PR-1 同一主题（「只能重启」类），但这几处的形状不同：不是 permit 泄漏，而是
// daemon 在持有 PID 锁的状态下无限等待外部进程/主机。其中启动探针那条是本次审计里
// **唯一一条连重启都救不回来**的路径：锁已经拿到、端口永远不监听，于是
// `agent-workflow start` 只会告诉你「another daemon is already running」。
//
// 设计门二轮的两条修正锁在这里：
// RFC-226 supersedes the OpenCode half of that historical decision: OpenCode
// is optional and must not execute at boot. The git half remains a hard,
// bounded platform gate because every repository task needs merge-back.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { renderPlantuml } from '../src/platform/http/plantuml'

const startSource = readDaemonGraphSource()
const gitVersionSource = readFileSync(
  resolve(import.meta.dir, '..', 'src', 'platform', 'workspace', 'local', 'gitVersion.ts'),
  'utf8',
)

describe('RFC-208 / RFC-226 · boot probes', () => {
  test('OpenCode is absent from the daemon boot gate', () => {
    const begin = startSource.indexOf('export async function startCommand')
    const end = startSource.indexOf('async function composeDaemonApplication<', begin)
    expect(begin).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(begin)
    const boot = startSource.slice(begin, end)
    expect(boot).not.toContain("getRuntimeDriver('opencode')")
    expect(boot).not.toContain('ocDriver.probe')
    expect(boot).not.toContain('opencode probe ok')
    expect(startSource).toContain(
      "opencodeVersion: phase.kind === 'daemon' ? null : (input.testSeams?.opencodeVersion ?? null)",
    )
  })

  test('the git boot probe remains bounded', () => {
    const call = gitVersionSource.slice(
      gitVersionSource.indexOf("runGit(process.cwd(), ['--version']"),
      gitVersionSource.indexOf("runGit(process.cwd(), ['--version']") + 120,
    )
    expect(call).toContain('timeoutMs')
  })
})

describe('RFC-208 · external PlantUML host cannot hang the daemon', () => {
  test('a never-settling PlantUML endpoint fails fast instead of pinning the request', async () => {
    // A user-configured EXTERNAL host — far likelier to black-hole than the
    // local daemon. Every one of the three fallbacks used a bare fetch with no
    // AbortSignal, and `await r.text()` was unbounded as well.
    let sawSignal = false
    const started = Date.now()
    const res = await renderPlantuml({
      endpoint: 'http://plantuml.invalid',
      source: '@startuml\nA -> B\n@enduml',
      authHeader: undefined,
      fetchImpl: ((_url: string, init?: RequestInit) => {
        if (init?.signal) sawSignal = true
        return new Promise<Response>((_ok, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason ?? new DOMException('aborted', 'AbortError'))
          })
        })
      }) as unknown as typeof fetch,
      timeoutMs: 120,
    })

    expect(sawSignal).toBe(true)
    expect(res.kind).toBe('failed')
    expect(Date.now() - started).toBeLessThan(10_000)
  }, 30_000)
})

describe('RFC-208 · a failed filesystem rollback cannot strand a skill operation lock', () => {
  // RFC-401 T5：新建、写版本、删除都经 skill 写入场景（`skillAtomicApply.ts`），旧的 reserve 回滚整段删除。原缺陷的形状——存储清理
  // 一抛异常（EPERM / EBUSY / ENOTEMPTY），后面的数据库回滚就不执行，锁永远不释放、该技能永远 409——在新结构里由两点排除：
  // 补偿逐个工件捕获清理错误并汇报（不抛出），journal 照样记账；未完成的补偿由 AtomicApply 恢复重试，终态写回同一事务释放锁。
  // 行为由 `rfc401-skill-write-stack`「an incomplete compensation is finished by recovery, which then releases the lock」锁定。
  const sceneSource = readFileSync(
    resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'resource-catalog',
      'infrastructure',
      'skills',
      'skillAtomicApply.ts',
    ),
    'utf8',
  )

  test('compensation catches every storage cleanup and reports it instead of throwing past the settlement', () => {
    const start = sceneSource.indexOf('export async function compensateSkillArtifacts(')
    expect(start).toBeGreaterThan(0)
    const body = sceneSource.slice(
      start,
      sceneSource.indexOf('export function createSkillApplyScene('),
    )
    expect(body).toMatch(
      /try \{[\s\S]*await content\.creationContent\.discard\([\s\S]*\} catch \(error\) \{\s*errors\.push\(error\)/,
    )
    expect(body).toContain('return errors')
    // 每一次写入都把技能锁的释放交给终态结算。
    expect(sceneSource.match(/settle: settle\(journalId\)/g)).toHaveLength(3)
  })
})

describe('RFC-208 · git cache work is killable, not just race-able', () => {
  const cacheSource = readFileSync(
    resolve(
      import.meta.dir,
      '..',
      'src',
      'modules',
      'source-control',
      'infrastructure',
      'local',
      'repositoryMirrorCache.ts',
    ),
    'utf8',
  )

  // The pre-existing `withTimeout` here is only a Promise.race: it rejects the
  // CALLER while the git child keeps running and the per-URL serial queue stays
  // held, so the next request for that URL waits behind a corpse. Bounding the
  // child is what actually frees both. Design gate §6-5 / §6-13.
  test('cold clone and both fetch paths pass a timeout to the git child', () => {
    // RFC-205 G1 / RFC-254 T20 adapted: the clone + warm-fetch calls now thread
    // the credential lease's `leadingArgs` (`-c credential.helper=…`) ALONGSIDE
    // the same timeoutMs, across multi-line calls. The lock's point — the git
    // child is time-bounded — holds; pin the whitespace-normalised fragment
    // (`…cloneArgs], { timeoutMs`) instead of the exact old single-line call, and
    // pin the centralized fetch helper's child timeout and prove both warm reuse
    // and manual/background refresh call that same bounded helper.
    const collapsed = cacheSource.replace(/\s+/g, ' ')
    expect(collapsed).toContain('...cloneArgs], { timeoutMs,')
    expect(collapsed).toContain(
      "'fetch', '--all', '--prune', '--tags'], { timeoutMs: input.timeoutMs",
    )
    expect(cacheSource.match(/await fetchSanitizedOrigin\(\{/g)).toHaveLength(2)
  })

  test('spawnGit kills the whole process group, like runGit', () => {
    // `git clone` delegates to ssh / credential helpers; killing only the direct
    // child leaves those holding the pipes.
    const fn = cacheSource.slice(
      cacheSource.indexOf('async function spawnGit'),
      cacheSource.indexOf('export interface GitRepoCacheDeps'),
    )
    expect(fn).toContain('detached: true')
    expect(fn).toContain("process.kill(-proc.pid, 'SIGKILL')")
  })

  test('cache-dir deletion is async so it cannot block the event loop', () => {
    // rmSync on a large mirror stalls Bun's single loop for the whole walk —
    // during which no timer can fire, so any racing timeout is inert and every
    // other request to the daemon stalls too.
    const del = cacheSource.slice(
      cacheSource.indexOf('withUrlLock(row.urlHash, async () => {\n    try {'),
      cacheSource.indexOf('deleting DB row anyway'),
    )
    expect(del).toContain('await rm(row.localPath')
    expect(del).not.toContain('rmSync(row.localPath')
  })
})
