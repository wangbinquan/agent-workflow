// RFC-746 C2 — `scriptEnvTtlDays`: for how many days the packages installed for script nodes are kept without being used.
//
// Until now nothing read it, so whatever a file says today has to go on being read: a program that refuses its own
// configuration does not start. These cases catch the two ways to get that wrong: a limit meant for saving that is also
// applied to reading, and 0 ("never delete") refused where it is promised.

import { describe, expect, test } from 'bun:test'
import { ConfigPatchSchema, ConfigSchema, DEFAULT_CONFIG } from '../src/schemas/config.js'

const read = (scriptEnvTtlDays: unknown) =>
  ConfigSchema.safeParse({ ...DEFAULT_CONFIG, scriptEnvTtlDays })
const saved = (scriptEnvTtlDays: unknown) => ConfigPatchSchema.safeParse({ scriptEnvTtlDays })

describe('how long script environments are kept', () => {
  test('30 days where nothing is written', () => {
    const { scriptEnvTtlDays, ...older } = DEFAULT_CONFIG
    expect(scriptEnvTtlDays).toBe(30)
    expect(ConfigSchema.parse(older).scriptEnvTtlDays).toBe(30)
  })

  test('a stored number is read as it is: 0, one within the limit for saving, and one far above it', () => {
    for (const days of [0, 1, 3650, 3651, 10_000]) {
      const parsed = read(days)
      expect({ days, read: parsed.success && parsed.data.scriptEnvTtlDays }).toEqual({
        days,
        read: days,
      })
    }
    for (const wrong of [-1, 1.5, '30', null]) {
      expect({ wrong, read: read(wrong).success }).toEqual({ wrong, read: false })
    }
  })

  test('0 to 3650 can be saved', () => {
    for (const days of [0, 1, 3650]) {
      const parsed = saved(days)
      expect({ days, saved: parsed.success && parsed.data }).toEqual({
        days,
        saved: { scriptEnvTtlDays: days },
      })
    }
    for (const wrong of [-1, 3651, 10_000, 1.5, '30']) {
      expect({ wrong, saved: saved(wrong).success }).toEqual({ wrong, saved: false })
    }
  })
})
