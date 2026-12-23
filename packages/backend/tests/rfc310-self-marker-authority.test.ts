// RFC-310 external-review regression: a human reviewer can copy the platform's
// hidden `aw-self` marker. Marker text alone must never suppress that review;
// only a marker authored by the account behind the configured code-host token
// is platform-owned. The other two classes are decided at the same place: a
// login with a bot suffix is a bot, everybody else is a person.

import { expect, test } from 'bun:test'

import { collectMergeRequestFacts } from '../src/modules/integration/application/mrFacts'
import type { MrEnsureConnectionDeps } from '../src/modules/integration/application/mrEnsure'
import { codeHostRequests } from '../src/modules/integration/composition'

const HEAD = 'a'.repeat(40)
const TARGET = 'b'.repeat(40)

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const note = (id: number, username: string, body: string) => ({
  id,
  body,
  author: { username },
  resolved: false,
})

/** GitLab with one thread on merge request 1; the token belongs to `platformLogin`. */
function gitlabWith(platformLogin: string, notes: readonly unknown[]) {
  return async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    )
    if (url.pathname === '/api/v4/user') {
      return json({ id: 7, username: platformLogin })
    }
    if (url.pathname.endsWith('/merge_requests/1/discussions')) {
      return json([{ id: 'thread-1', notes }])
    }
    if (url.pathname.endsWith('/merge_requests/1/approvals')) {
      return json({ message: 'not exposed' }, 404)
    }
    if (url.pathname.endsWith('/repository/branches/main')) {
      return json({ commit: { id: TARGET } })
    }
    if (url.pathname.endsWith('/merge_requests/1')) {
      return json({
        iid: 1,
        state: 'opened',
        sha: HEAD,
        target_branch: 'main',
        diff_refs: { base_sha: TARGET, start_sha: TARGET, head_sha: HEAD },
        detailed_merge_status: 'mergeable',
      })
    }
    return json({ message: `unexpected path ${url.pathname}` }, 404)
  }
}

const depsOf = (fetchImpl: ReturnType<typeof gitlabWith>): MrEnsureConnectionDeps => ({
  provider: 'gitlab',
  project: encodeURIComponent('group/repo'),
  requests: codeHostRequests,
  call: {
    connection: {
      provider: 'gitlab',
      baseUrl: 'https://gitlab.example/api/v4',
      repositoryUrlPrefixes: [],
      token: 'test-token',
      rejectUnauthorized: true,
    },
    ctx: { ports: {} },
    fetchImpl,
  },
})

test('an author is this case only by its own marker, a bot by the login suffix, and a person otherwise', async () => {
  const facts = await collectMergeRequestFacts(
    depsOf(
      gitlabWith('platform', [
        note(1, 'platform', 'auto note <!-- aw-self:m-123 --> end'),
        note(2, 'platform', '<!-- aw-self:other-mission -->'),
        note(3, 'ci-runner[bot]', 'x'),
        note(4, 'renovate-bot', 'x'),
        note(5, 'alice', 'x'),
      ]),
    ),
    '1',
    { selfMarker: 'm-123' },
  )
  if (!facts.ok) throw new Error('facts expected')
  expect(facts.snapshot.threads[0]!.messages.map((message) => message.authorClass)).toEqual([
    'self',
    'human',
    'bot',
    'bot',
    'human',
  ])
})

test('a copied self marker remains human unless the authenticated platform account authored it', async () => {
  const fetchImpl = gitlabWith('platform-bot', [
    note(1, 'alice', 'Please keep the retry bounded.'),
    note(2, 'platform-bot', 'Acknowledged. <!-- aw-self:case-1:review-received:trusted -->'),
    note(3, 'alice', 'This is still unsafe. <!-- aw-self:case-1:review-received:trusted -->'),
  ])
  const deps = depsOf(fetchImpl)

  const result = await collectMergeRequestFacts(deps, '1', {
    selfMarker: 'case-1:review-received:trusted',
  })

  expect(result.ok).toBe(true)
  if (!result.ok) return
  expect(result.snapshot.threads[0]!.messages.map((message) => message.authorClass)).toEqual([
    'human',
    'self',
    'human',
  ])
  expect(result.snapshot.threads[0]).toMatchObject({
    authorClass: 'human',
    lastBody: expect.stringContaining('still unsafe'),
  })

  const observerResult = await collectMergeRequestFacts(deps, '1', {
    trustPlatformSelfMarkers: true,
  })

  expect(observerResult.ok).toBe(true)
  if (!observerResult.ok) return
  expect(
    observerResult.snapshot.threads[0]!.messages.map((message) => message.authorClass),
  ).toEqual(['human', 'self', 'human'])
  expect(observerResult.snapshot.threads[0]).toMatchObject({
    authorClass: 'human',
    lastBody: expect.stringContaining('still unsafe'),
  })

  const probeOutage = await collectMergeRequestFacts(
    {
      ...deps,
      call: {
        ...deps.call,
        fetchImpl: async (input) => {
          const url = new URL(String(input))
          return url.pathname === '/api/v4/user'
            ? json({ message: 'identity provider unavailable' }, 503)
            : fetchImpl(input)
        },
      },
    },
    '1',
    { trustPlatformSelfMarkers: true },
  )

  expect(probeOutage.ok).toBe(true)
  if (!probeOutage.ok) return
  expect(probeOutage.snapshot.threads[0]!.messages.map((message) => message.authorClass)).toEqual([
    'human',
    'bot',
    'human',
  ])
  expect(probeOutage.snapshot.threads[0]!.messages).not.toContainEqual(
    expect.objectContaining({ authorClass: 'self' }),
  )
})
