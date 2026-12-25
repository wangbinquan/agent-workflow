// RFC-739 — what a hosted deployment reads about its runtimes: which platform Agent profile runs which runtime and model
// (`AW_AGENT_PROFILES`), and what the running CrewStation release can do. Until then the hosted assembly root read both.
import { describe, expect, test } from 'bun:test'
import { readHostedAgentProfiles } from '@/modules/runtime-management/infrastructure/crewstation/hostedAgentProfiles'
import { createHostedCapabilities } from '@/modules/runtime-management/infrastructure/crewstation/hostedCapabilities'

const PROFILE = '00000000-0000-4000-8000-000000000739'
const OTHER_PROFILE = '00000000-0000-4000-8000-000000000740'

describe('AW_AGENT_PROFILES', () => {
  test('one profile per runtime and model, in the stated order', () => {
    const profiles = [
      { protocol: 'opencode', model: null, agentProfileId: PROFILE },
      { protocol: 'opencode', model: 'provider/model', agentProfileId: PROFILE },
      { protocol: 'claude-code', model: null, agentProfileId: OTHER_PROFILE },
    ] as const
    expect(readHostedAgentProfiles(JSON.stringify(profiles))).toEqual(profiles)
  })

  test('a hosted deployment has at least one, and one is enough', () => {
    const refusal = 'Too small: expected array to have >=1 items'
    for (const text of [undefined, '[]'])
      expect(() => readHostedAgentProfiles(text)).toThrow(refusal)
    const only = [{ protocol: 'opencode', model: null, agentProfileId: PROFILE }] as const
    expect(readHostedAgentProfiles(JSON.stringify(only))).toEqual(only)
  })

  test('two profiles for one runtime and model cannot both be chosen', () => {
    const twice = [PROFILE, OTHER_PROFILE].map((agentProfileId) => ({
      protocol: 'opencode',
      model: null,
      agentProfileId,
    }))
    expect(() => readHostedAgentProfiles(JSON.stringify(twice))).toThrow(
      'AW_AGENT_PROFILES contains duplicate runtime/model mappings',
    )
  })

  test('an unknown runtime, a profile id that is none and a text that is no JSON are refused', () => {
    const valid = { protocol: 'opencode', model: null, agentProfileId: PROFILE }
    for (const [changed, refusal] of [
      [{ protocol: 'other' }, 'Invalid option'],
      [{ agentProfileId: 'profile' }, 'Invalid uuid'],
    ] as const)
      expect(() => readHostedAgentProfiles(JSON.stringify([{ ...valid, ...changed }]))).toThrow(
        refusal,
      )
    expect(() => readHostedAgentProfiles('[')).toThrow(SyntaxError)
  })
})

describe('the capabilities of the running release', () => {
  /** A platform that answers each question with the next of `answers`; an `Error` is a failed request. */
  function platform(...answers: unknown[]) {
    const asked: string[] = []
    return {
      asked,
      get: async <T>(path: string): Promise<T> => {
        asked.push(path)
        const answer = answers.shift()
        if (answer instanceof Error) throw answer
        return answer as T
      },
    }
  }
  const capabilities = (releaseId: string) => ({ protocolVersion: 3, releaseId, agentProfiles: [] })

  test('every read asks the platform again', async () => {
    const api = platform(capabilities('release-1'), capabilities('release-2'))
    const { read } = createHostedCapabilities(api)
    expect((await read()).releaseId).toBe('release-1')
    expect((await read()).releaseId).toBe('release-2')
    expect(api.asked).toEqual(Array(2).fill('/v3/business-execution/capabilities'))
  })

  test('a read says what went wrong: no answer, or an answer of another protocol', async () => {
    const down = new Error('platform is down')
    const { read } = createHostedCapabilities(
      platform(down, { ...capabilities('release-1'), protocolVersion: 2 }),
    )
    await expect(read()).rejects.toBe(down)
    await expect(read()).rejects.toThrow()
  })

  test('a daemon starts with the answer, or with an unknown release that has no profiles', async () => {
    expect(
      await createHostedCapabilities(platform(capabilities('release-1'))).initial(),
    ).toMatchObject({ releaseId: 'release-1' })
    for (const answer of [new Error('platform is down'), { protocolVersion: 2 }])
      expect(await createHostedCapabilities(platform(answer)).initial()).toEqual({
        protocolVersion: 3,
        releaseId: 'unavailable',
        agentProfiles: [],
      })
  })
})
