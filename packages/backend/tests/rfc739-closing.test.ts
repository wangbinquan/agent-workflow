// RFC-739 (design §6): who closes what an assembly opened used to be written out wherever something was opened, each time with
// a try and a catch of its own. Guarded here: what is built on a resource keeps it open; a build that fails closes it before
// the failure travels on; a use closes it whatever came of the use; and of two pieces of work both run, the first failure told.
import { describe, expect, test } from 'bun:test'
import { closeAfter, closeOnFailure, settleBoth } from '@/platform/contracts/closing'

/** Something opened, and in which order things happened to it. */
function opened(closing: () => void | Promise<void> = () => {}) {
  const happened: string[] = []
  return {
    happened,
    resource: {
      name: 'database',
      async close() {
        happened.push('closing')
        await closing()
        happened.push('closed')
      },
    },
  }
}

const failure = new Error('building failed')
const closeFailure = new Error('closing failed')

describe('what is built on an opened resource', () => {
  test('keeps it open: the caller closes it when it is done with what was built', async () => {
    const { resource, happened } = opened()
    const built = await closeOnFailure(resource, async (given) => {
      expect(given).toBe(resource)
      return { reads: given.name }
    })
    expect(built).toEqual({ reads: 'database' })
    expect(happened).toEqual([])
  })

  for (const [how, build] of [
    [
      'before its first wait',
      () => {
        throw failure
      },
    ],
    [
      'after a wait',
      async () => {
        await Promise.resolve()
        throw failure
      },
    ],
  ] as const)
    test(`a build that fails ${how} closes it first, and only then reports its failure`, async () => {
      const held = Promise.withResolvers<void>()
      const entered = Promise.withResolvers<void>()
      const { resource, happened } = opened(() => {
        entered.resolve()
        return held.promise
      })
      let told: unknown
      const building = closeOnFailure(resource, build).catch((error: unknown) => {
        told = error
      })
      await entered.promise
      expect(happened).toEqual(['closing'])
      expect(told).toBeUndefined()
      held.resolve()
      await building
      expect(told).toBe(failure)
      expect(happened).toEqual(['closing', 'closed'])
    })

  // As in the places it was collected from: a connection that cannot even be closed is what has to be looked at first.
  test('when closing fails as well, the failure of the close is what is reported', async () => {
    const { resource } = opened(() => {
      throw closeFailure
    })
    await expect(closeOnFailure(resource, () => Promise.reject(failure))).rejects.toBe(closeFailure)
  })
})

describe('a use of an opened resource', () => {
  test('is over when the resource is closed, and answers what the use answered', async () => {
    const { resource, happened } = opened()
    const answer = await closeAfter(resource, async (given) => {
      happened.push(`using ${given.name}`)
      return 42
    })
    expect(answer).toBe(42)
    expect(happened).toEqual(['using database', 'closing', 'closed'])
  })

  test('closes the resource when it fails, and passes its failure on', async () => {
    const { resource, happened } = opened()
    await expect(
      closeAfter(resource, () => {
        throw failure
      }),
    ).rejects.toBe(failure)
    expect(happened).toEqual(['closing', 'closed'])
  })

  test('does not hide a close that failed', async () => {
    const { resource } = opened(() => {
      throw closeFailure
    })
    await expect(closeAfter(resource, () => 'done')).rejects.toBe(closeFailure)
  })
})

describe('two pieces of work that both have to run', () => {
  const work = (name: string, done: string[], error?: Error) => async () => {
    await Promise.resolve()
    done.push(name)
    if (error !== undefined) throw error
  }

  test('both run and nothing is reported', async () => {
    const done: string[] = []
    await expect(settleBoth(work('one', done), work('two', done))).resolves.toBeUndefined()
    expect(done).toEqual(['one', 'two'])
  })

  test('the second is not dropped because the first failed, and is over before the failure is reported', async () => {
    const done: string[] = []
    const second = Promise.withResolvers<void>()
    let told: unknown
    const both = settleBoth(work('one', done, failure), async () => {
      await second.promise
      done.push('two')
    }).catch((error: unknown) => {
      told = error
    })
    await Bun.sleep(0)
    expect(done).toEqual(['one'])
    expect(told).toBeUndefined()
    second.resolve()
    await both
    expect(done).toEqual(['one', 'two'])
    expect(told).toBe(failure)
  })

  test('a failure of the second alone is reported; of two failures, the first', async () => {
    const other = new Error('the other one')
    await expect(settleBoth(work('one', []), work('two', [], other))).rejects.toBe(other)
    await expect(settleBoth(work('one', [], failure), work('two', [], other))).rejects.toBe(failure)
  })
})
