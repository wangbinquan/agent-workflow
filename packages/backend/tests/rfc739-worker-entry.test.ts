// RFC-739 (design §6): five files chose for themselves how their Worker is opened — by its entry name in a compiled binary, by
// a file URL from source. Guarded here: the one place that chooses now answers each form in its own build. A wrong answer in a
// binary is ModuleNotFound for every Worker, while every test run from source stays green.
import { expect, test } from 'bun:test'
import { workerEntry } from '@/platform/execution/workerEntry'

const entry = {
  compiled: './bootstrap/maintenanceWorker.ts',
  source: new URL('../src/bootstrap/maintenanceWorker.ts', import.meta.url),
} as const

/** What the compile step defines for the binary (`scripts/build-binary.ts`), for the length of one call. */
function inBuild(compiled: boolean): string {
  const scope = globalThis as { AW_COMPILED_BUILD?: boolean }
  expect('AW_COMPILED_BUILD' in scope).toBe(false)
  scope.AW_COMPILED_BUILD = compiled
  try {
    return workerEntry(entry)
  } finally {
    delete scope.AW_COMPILED_BUILD
  }
}

test('run from source, the Worker is opened by the file URL', () => {
  const opened = workerEntry(entry)
  expect(opened).toBe(entry.source.href)
  expect(opened.startsWith('file://')).toBe(true)
})

test('in a compiled binary, the Worker is opened by the name of its entry below `src/`', () => {
  expect(inBuild(true)).toBe('./bootstrap/maintenanceWorker.ts')
})

test('a build that says it is not compiled is run from source', () => {
  expect(inBuild(false)).toBe(entry.source.href)
})
