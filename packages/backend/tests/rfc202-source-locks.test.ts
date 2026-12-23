// RFC-202 — a task that ends closes the reviews and questions that still wait on it. The sweep itself has behaviour tests;
// that the daemon hands it to the committed-event consumer only shows in the source (RFC-735 took the call out and every
// test stayed green). The other locks of this file became behaviour: the stop reason at every settle point
// (`task-settlement-interruption`), the closed-round wording and the cancel button (frontend route tests).

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { blindClauses, brokenPlaces, type PlacedLock } from '../../shared/tests/helpers/sourceLock'

const BINDING = {
  sweep: {
    at: 'daemonSession.ts',
    order: [
      'createTaskLifecycleDurableConsumerDefinitions({',
      'async closeTerminalGates(taskId, status) {',
      'await terminalSweep.run({ taskId, cause: `task-${status}` })',
    ],
  },
} satisfies Record<string, PlacedLock>

test('the end of a task closes its open reviews and questions', () => {
  const read = (file: string) =>
    readFileSync(resolve(import.meta.dir, '../src/bootstrap', file), 'utf8')
  expect(brokenPlaces(read, BINDING)).toEqual([])
})

test('negative control: a source that breaks a clause is seen', () => {
  expect(blindClauses(BINDING)).toEqual([])
})
