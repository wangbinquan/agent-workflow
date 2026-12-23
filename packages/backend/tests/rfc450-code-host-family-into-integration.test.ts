// RFC-450 — 代码平台连接与调用归 integration（RFC-294 W4 B / D 第十五步）。
//
// 锁四件事：
// ① 旧文件不回来、没有人取旧路径，不再由本文件逐条查（RFC-735）：旧的顶层目录由 `architecture/rfc317-module-boundary.test.ts` 的
//    顶层名单盖住，没有人取的文件由「生产可达」盖住，取一个不存在的文件编译不过。
// ② 「测试连接」用例（原在 routes/codeHosts.ts 的测试端点）：未传字段回落已存值、只在测的就是已存那套时回写、
//    缺字段报 `code-host-not-configured`、GitHub 关闭 TLS 校验报 `code-host-tls-option-unsupported`。
// ③ MR 用例只经绑定里的 `requests` 发请求。
// ④ 装配：个人凭据路由用的探测把出站 fetch 注入点绑在 composition 上。
import { describe, expect, test } from 'bun:test'
import type { CodeHostProvider, CodeHostTestResult } from '@agent-workflow/shared'
import { testCodeHostConnection } from '@/modules/integration/application/codeHostConnectionTest'
import { observeMergeRequest } from '@/modules/integration/application/mrEnsure'
import type {
  CodeHostCallDeps,
  CodeHostCallSpec,
  CodeHostRequests,
  ResolvedCodeHostConnection,
} from '@/modules/integration/application/ports/codeHostCalls'
import type { CodeHostConnectionCredential } from '@/modules/integration/application/ports/codeHostConnections'
import { composeCodeHostConnectionProbe } from '@/modules/integration/composition'
import { ValidationError } from '@/platform/errors/domainErrors'

describe('RFC-450 —— 测试连接用例', () => {
  const STORED: ResolvedCodeHostConnection = {
    provider: 'gitlab',
    baseUrl: 'https://gitlab.example.test/api/v4',
    repositoryUrlPrefixes: [],
    token: 'stored-token',
    rejectUnauthorized: true,
  }
  const RESULT: CodeHostTestResult = { ok: true, at: 1, login: 'aw-bot' }

  function fixture(stored: ResolvedCodeHostConnection | null) {
    const probed: CodeHostConnectionCredential[] = []
    const recorded: Array<{ provider: CodeHostProvider; result: CodeHostTestResult }> = []
    const deps = {
      service: {
        resolve: async () => stored,
        recordTest: async (provider: CodeHostProvider, result: CodeHostTestResult) => {
          recorded.push({ provider, result })
        },
      },
      probe: {
        probe: async (credential: CodeHostConnectionCredential) => {
          probed.push(credential)
          return RESULT
        },
      },
    }
    return { deps, probed, recorded }
  }

  test('未传字段回落已存值；测的就是已存那套时回写结果', async () => {
    const { deps, probed, recorded } = fixture(STORED)
    expect(await testCodeHostConnection(deps, 'gitlab', {})).toBe(RESULT)
    expect(probed).toEqual([
      {
        provider: 'gitlab',
        baseUrl: STORED.baseUrl,
        token: STORED.token,
        rejectUnauthorized: true,
      },
    ])
    expect(recorded).toEqual([{ provider: 'gitlab', result: RESULT }])
  })

  test('草稿值与已存值不同：只探测草稿，不回写', async () => {
    const { deps, probed, recorded } = fixture(STORED)
    await testCodeHostConnection(deps, 'gitlab', { token: 'draft-token' })
    expect(probed.map((credential) => credential.token)).toEqual(['draft-token'])
    expect(recorded).toEqual([])
  })

  test('既没有已存凭据也没给齐 base URL 与 token：code-host-not-configured，且不探测', async () => {
    const { deps, probed } = fixture(null)
    const failure = await testCodeHostConnection(deps, 'gitlab', {
      baseUrl: STORED.baseUrl,
    }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ValidationError)
    expect((failure as ValidationError).code).toBe('code-host-not-configured')
    expect(probed).toEqual([])
  })

  test('GitHub 关闭 TLS 校验：code-host-tls-option-unsupported，且不探测', async () => {
    const { deps, probed } = fixture(null)
    const failure = await testCodeHostConnection(deps, 'github', {
      baseUrl: 'https://api.github.com',
      token: 't',
      rejectUnauthorized: false,
    }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ValidationError)
    expect((failure as ValidationError).code).toBe('code-host-tls-option-unsupported')
    expect(probed).toEqual([])
  })
})

const STORED_CONNECTION: ResolvedCodeHostConnection = {
  provider: 'gitlab',
  baseUrl: 'https://gitlab.example.test/api/v4',
  repositoryUrlPrefixes: [],
  token: 'mr-token',
  rejectUnauthorized: true,
}

describe('RFC-450 —— MR 用例经绑定里的 requests', () => {
  test('observeMergeRequest 只经绑定给的 requests 发请求', async () => {
    const sent: Array<{ spec: CodeHostCallSpec; deps: CodeHostCallDeps }> = []
    const requests: CodeHostRequests = {
      executeCodeHostCall: async (spec, deps) => {
        sent.push({ spec, deps })
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({
            iid: 7,
            source_branch: 'feat',
            target_branch: 'main',
            state: 'opened',
            web_url: 'https://gitlab.example.test/grp/repo/-/merge_requests/7',
            sha: 'a'.repeat(40),
          }),
          truncated: false,
          method: 'GET',
          pathname: '/projects/grp%2Frepo/merge_requests/7',
        }
      },
      probeCodeHostConnection: async () => {
        throw new Error('observe never probes the connection')
      },
    }
    const out = await observeMergeRequest(
      {
        provider: 'gitlab',
        project: 'grp%2Frepo',
        call: { connection: { ...STORED_CONNECTION }, ctx: { ports: {} } },
        requests,
      },
      '7',
    )
    expect(out).toEqual({
      ok: true,
      mr: {
        mrRef: '7',
        state: 'opened',
        sourceSha: 'a'.repeat(40),
        targetBranch: 'main',
        webUrl: 'https://gitlab.example.test/grp/repo/-/merge_requests/7',
      },
    })
    expect(sent.map(({ spec }) => spec)).toEqual([
      { provider: 'gitlab', action: 'mr.get', params: { project: 'grp%2Frepo', mr: '7' } },
    ])
    expect(sent[0]?.deps.projectFallback).toEqual({ ok: true, value: 'grp%2Frepo' })
  })
})

describe('RFC-450 —— 装配', () => {
  test('个人凭据路由用的探测把出站 fetch 注入点绑在 composition 上', async () => {
    const seen: string[] = []
    const probe = composeCodeHostConnectionProbe({
      fetchImpl: async (url) => {
        seen.push(url)
        return new Response(JSON.stringify({ username: 'aw-bot' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    const result = await probe.probe({
      provider: 'gitlab',
      baseUrl: 'https://gitlab.example.test/api/v4',
      token: 't',
      rejectUnauthorized: true,
    })
    expect(result).toMatchObject({ ok: true, login: 'aw-bot' })
    expect(seen).toEqual(['https://gitlab.example.test/api/v4/user'])
  })
})
