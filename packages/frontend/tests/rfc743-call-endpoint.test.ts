// RFC-743 — the page's call of an endpoint contract (design §2.5, §2.8, §8.4).
//
// First half: what does not compile about a call. The type check is the test: a wrong form that starts to compile leaves its
// `// @ts-expect-error` unused, which is an error. The forms stand in functions nobody calls. The contract's and the route's
// half is in `packages/backend/tests/rfc743-endpoint-contract-types.test.ts`.
// Second half: what one call sends, and that it goes through `api.request`, the one place a test has to stand in for.

import { QueryClient, useMutation } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { z } from 'zod'
import { defineEndpoint, type EndpointContract } from '@agent-workflow/shared/api/endpoint'
import { cancelChangeNarrativeEndpoint } from '@agent-workflow/shared/api/workspaceInsight'
import { api, ApiError } from '../src/api/client'
import { callEndpoint, type Call } from '../src/api/endpoint'
import { setBaseUrl, setToken } from '../src/stores/auth'

const listNotes = defineEndpoint({
  method: 'GET',
  path: '/api/rfc743/notes',
  query: z.object({ after: z.string().optional(), limit: z.string() }),
  body: null,
  response: z.object({ items: z.array(z.object({ id: z.string() })) }),
})
const addNote = defineEndpoint({
  method: 'PUT',
  path: '/api/rfc743/tasks/:taskId/notes/:noteId',
  query: null,
  body: z.object({ text: z.string(), tags: z.array(z.string()).default([]) }),
  response: z.object({ id: z.string() }),
})
const ping = defineEndpoint({
  method: 'POST',
  path: '/api/rfc743/ping',
  query: null,
  body: null,
  response: null,
})
const params = { taskId: 't1', noteId: 'n1' }

// Functions in between, as pages write them: each takes any contract and is judged where it is called (design §2.5).
const forward = <C extends EndpointContract>(contract: C, call: Call<C>) =>
  callEndpoint(contract, call)
const twice = <C extends EndpointContract>(contract: C, call: Call<C>) => forward(contract, call)
/** What a hook hands to `useMutation`. */
const mutationOf = <C extends EndpointContract>(contract: C) => ({
  mutationFn: (call: Call<C>) => callEndpoint(contract, call),
})

/** No contract, though it has every member of one: only what `defineEndpoint` returned is, and only unchanged. */
function notContracts(anyContract: EndpointContract) {
  const none = { query: null, body: null } as const
  const byHand = { ...none, method: 'POST', path: '/api/rfc743/ping', response: null } as const
  const otherPath = { ...ping, path: '/api/rfc743/pong' } as const
  const otherMethod = { ...ping, method: 'DELETE' } as const
  const otherAnswer = { ...ping, response: z.string() } as const
  const otherBody = { ...addNote, body: z.object({ note: z.string() }) } as const
  const otherQuery = { ...listNotes, query: z.object({ page: z.string() }) } as const
  const note = { params, body: { text: 'x' } }
  const moreInTheAnswer = z.object({ id: z.string(), at: z.number() })

  // @ts-expect-error — written on the spot
  void callEndpoint({ method: 'POST', path: '/api/rfc743/ping', ...none, response: null }, {})
  // @ts-expect-error — a copy with another path
  void callEndpoint({ ...ping, path: '/api/rfc743/pong' }, {})
  // @ts-expect-error — with another method
  void callEndpoint({ ...ping, method: 'DELETE' }, {})
  // @ts-expect-error — with another answer
  void callEndpoint({ ...ping, response: z.string() }, {})
  // @ts-expect-error — with one more field in the answer, which fits the one without it
  void callEndpoint({ ...addNote, response: moreInTheAnswer }, note)
  // @ts-expect-error — with one fewer
  void callEndpoint({ ...addNote, response: z.object({}) }, note)
  // @ts-expect-error — with another body
  void callEndpoint(otherBody, { params, body: { note: 'x' } })
  // @ts-expect-error — with another query
  void callEndpoint(otherQuery, { query: { page: '1' } })
  // @ts-expect-error — the wide type: it asks for no parameter and says nothing about the answer
  void callEndpoint(anyContract, none)

  // @ts-expect-error — through a function: written on the spot
  void forward(byHand, {})
  // @ts-expect-error — another path
  void forward(otherPath, {})
  // @ts-expect-error — another method
  void forward(otherMethod, {})
  // @ts-expect-error — another answer
  void forward(otherAnswer, {})
  // @ts-expect-error — the wide type
  void forward(anyContract, none)

  // @ts-expect-error — through two functions: written on the spot
  void twice(byHand, {})
  // @ts-expect-error — another path
  void twice(otherPath, {})
  // @ts-expect-error — another method
  void twice(otherMethod, {})
  // @ts-expect-error — another answer
  void twice(otherAnswer, {})
  // @ts-expect-error — the wide type
  void twice(anyContract, none)

  // @ts-expect-error — through a hook: written on the spot
  mutationOf(byHand)
  // @ts-expect-error — another path
  void mutationOf(otherPath).mutationFn({})
  // @ts-expect-error — another method
  void mutationOf(otherMethod).mutationFn({})
  // @ts-expect-error — another answer
  void mutationOf(otherAnswer).mutationFn({})
  // @ts-expect-error — the wide type
  void mutationOf(anyContract).mutationFn(none)
}

async function wrongCalls(noteId: string | undefined) {
  // @ts-expect-error — a path parameter is missing
  void callEndpoint(addNote, { params: { taskId: 't1' }, body: { text: 'x' } })
  // @ts-expect-error — a path parameter has another name
  void callEndpoint(addNote, { params: { taskId: 't1', note: 'n1' }, body: { text: 'x' } })
  // @ts-expect-error — a path parameter may be undefined
  void callEndpoint(addNote, { params: { taskId: 't1', noteId }, body: { text: 'x' } })
  // @ts-expect-error — no parameters at all
  void callEndpoint(addNote, { body: { text: 'x' } })
  // @ts-expect-error — a required field of the body is missing
  void callEndpoint(addNote, { params, body: {} })
  // @ts-expect-error — a field of another type
  void callEndpoint(addNote, { params, body: { text: 1 } })
  // @ts-expect-error — a field the contract does not have, written in place
  void callEndpoint(addNote, { params, body: { text: 'x', tagz: [] } })
  // @ts-expect-error — the body is missing
  void callEndpoint(addNote, { params })
  // @ts-expect-error — a body where the contract has none
  void callEndpoint(ping, { body: { text: 'x' } })
  // @ts-expect-error — parameters where the path has none
  void callEndpoint(ping, { params })
  // @ts-expect-error — a query parameter has another name, written in place
  void callEndpoint(listNotes, { query: { limit: '1', before: 'x' } })
  // @ts-expect-error — a required query parameter is missing
  void callEndpoint(listNotes, { query: {} })
  // @ts-expect-error — the query is missing altogether
  void callEndpoint(listNotes, {})
  // @ts-expect-error — query values are text
  void callEndpoint(listNotes, { query: { limit: 1 } })
  // @ts-expect-error — a path is no contract
  void callEndpoint('/api/rfc743/ping', {})
  const forwardAny = (contract: EndpointContract, call: Call<EndpointContract>) =>
    callEndpoint(contract, call)
  // @ts-expect-error — a function typed by the wide type cannot be called
  void forwardAny(addNote, { query: null, body: { text: 'x' } })
  // @ts-expect-error — one that takes any contract asks for the same as the call itself: the body is missing
  void forward(addNote, { params })
  const page = await callEndpoint(listNotes, { query: { limit: '1' } })
  // @ts-expect-error — a field the answer does not have
  void page.item
  // @ts-expect-error — the answer is an object that holds the list, not the list
  void page.map((note: { id: string }) => note.id)
}

async function rightCalls() {
  const note = await callEndpoint(addNote, { params, body: { text: 'x' } })
  const page = await callEndpoint(listNotes, { query: { limit: '1', after: undefined } })
  const nothing: null = await callEndpoint(ping, { signal: new AbortController().signal })
  // The functions in between take any contract, and their answer is its answer.
  const same = await forward(addNote, { params, body: { text: 'x', tags: ['a'] } })
  const second = await twice(listNotes, { query: { limit: '1' } })
  const third = await mutationOf(addNote).mutationFn({ params, body: { text: 'x' } })
  const fourth: null = await mutationOf(ping).mutationFn({})
  return [
    note.id,
    page.items.map((item) => item.id),
    nothing,
    same.id,
    second.items,
    third.id,
    fourth,
  ]
}

describe('RFC-743 the compiler holds a call against its contract', () => {
  test('the forms are resident; the type check judges them', () => {
    const forms = [notContracts, wrongCalls, rightCalls]
    expect(forms.map((form) => typeof form)).toEqual(forms.map(() => 'function'))
  })
})

describe('RFC-743 callEndpoint', () => {
  const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
  const answer = (body: unknown, status = 200) =>
    fetchMock.mockResolvedValueOnce(
      new Response(body === null ? null : JSON.stringify(body), {
        status,
        headers: body === null ? {} : { 'content-type': 'application/json' },
      }),
    )
  const sent = () => {
    const [url, init] = fetchMock.mock.calls[0]!
    return [init.method, url, init.body]
  }

  beforeEach(() => {
    window.localStorage.clear()
    setBaseUrl('http://daemon.test')
    setToken('tok')
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    window.localStorage.clear()
  })

  test('method, encoded path and body are the contract’s; the answer is handed on', async () => {
    answer({ id: 'n1' })
    const note = await callEndpoint(addNote, {
      params: { taskId: 'a/b', noteId: 'ü ?#' },
      body: { text: 'x' },
    })
    expect(note).toEqual({ id: 'n1' })
    expect(sent()).toEqual([
      'PUT',
      'http://daemon.test/api/rfc743/tasks/a%2Fb/notes/%C3%BC%20%3F%23',
      '{"text":"x"}',
    ])
    const headers = fetchMock.mock.calls[0]![1].headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer tok')
    expect(headers['Content-Type']).toBe('application/json')
  })

  test('the query is sent as text, a parameter left undefined is not', async () => {
    answer({ items: [] })
    await callEndpoint(listNotes, { query: { limit: '7', after: undefined } })
    expect(sent()).toEqual(['GET', 'http://daemon.test/api/rfc743/notes?limit=7', undefined])
  })

  test('204 is `null`, and no body is sent where the contract has none', async () => {
    answer(null, 204)
    expect(await callEndpoint(ping, {})).toBeNull()
    expect(sent()).toEqual(['POST', 'http://daemon.test/api/rfc743/ping', undefined])
  })

  test('canceling the narrative sends what the page sent before it had a contract', async () => {
    answer(null, 204)
    await callEndpoint(cancelChangeNarrativeEndpoint, { params: { id: 'a/b' } })
    expect(sent()).toEqual([
      'POST',
      'http://daemon.test/api/tasks/a%2Fb/change-narrative/cancel',
      undefined,
    ])
  })

  test('a function that hands a contract on, and a hook around it, send the contract’s request', async () => {
    answer({ id: 'n1' })
    expect(await forward(addNote, { params, body: { text: 'x' } })).toEqual({ id: 'n1' })
    expect(sent()).toEqual([
      'PUT',
      'http://daemon.test/api/rfc743/tasks/t1/notes/n1',
      '{"text":"x"}',
    ])
    fetchMock.mockReset()
    answer(null, 204)
    const { result } = renderHook(() => useMutation(mutationOf(ping), new QueryClient()))
    await act(() => result.current.mutateAsync({}))
    expect(sent()).toEqual(['POST', 'http://daemon.test/api/rfc743/ping', undefined])
  })

  test('a refusal is the `ApiError` of every request', async () => {
    const issues = [{ path: ['text'], message: 'Required' }]
    answer({ ok: false, code: 'validation-failed', message: 'no', details: { issues } }, 422)
    const refused = await callEndpoint(addNote, { params, body: { text: '' } }).catch(
      (error: unknown) => error,
    )
    expect(refused).toBeInstanceOf(ApiError)
    expect(refused).toMatchObject({ status: 422, code: 'validation-failed', details: { issues } })
  })

  test('the caller’s signal and deadline reach the request', async () => {
    const pending = (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const abort = () => reject(init.signal!.reason as Error)
        if (init.signal!.aborted) abort()
        else init.signal!.addEventListener('abort', abort)
      })
    fetchMock.mockImplementation(pending)
    await expect(callEndpoint(ping, { deadlineMs: 20 })).rejects.toMatchObject({
      code: 'request-timeout',
    })
    const controller = new AbortController()
    const canceled = callEndpoint(ping, { signal: controller.signal })
    controller.abort()
    await expect(canceled).rejects.toMatchObject({ name: 'AbortError' })
  })

  test('it goes through `api.request`: standing in for that member is enough', async () => {
    const request = vi.spyOn(api, 'request').mockResolvedValue({ id: 'stub' })
    const { signal } = new AbortController()
    expect(
      await callEndpoint(addNote, { params, body: { text: 'x' }, signal, deadlineMs: 5 }),
    ).toEqual({ id: 'stub' })
    expect(request.mock.calls).toEqual([
      [
        '/api/rfc743/tasks/t1/notes/n1',
        { method: 'PUT', query: undefined, body: { text: 'x' }, signal, deadlineMs: 5 },
      ],
    ])
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
