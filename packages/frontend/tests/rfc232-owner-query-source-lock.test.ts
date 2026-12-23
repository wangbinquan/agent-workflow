// RFC-232/RFC-244 — only /tasks uses the owner-enriched operations wire.

import { describe, expect, test } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { blindClauses, brokenClauses, type SourceLock } from '../../shared/tests/helpers/sourceLock'

const read = (relative: string): string =>
  readFileSync(resolve(import.meta.dirname, '..', relative), 'utf8')

const LOCKS = {
  taskList: {
    says: [
      'const query = useTaskOperationsPage(',
      'selectedSource?.id',
      '<OwnerLabel ownerUserId={item.ownerUserId} owner={item.owner} wrap />',
    ],
  },
  catalogHook: {
    says: ["'/api/task-catalog'", 'TaskCatalogPageSchema.parse(payload)', 'type: sourceId'],
    never: ['provider'],
  },
  summaryConsumer: { never: ['include_owner', 'TaskListItem', 'TaskOperationsListItem'] },
} satisfies Record<string, SourceLock>

describe('RFC-232 — task-list owner query isolation', () => {
  test('/tasks opts in while homepage feeds and schedule run history keep TaskSummary', () => {
    expect(brokenClauses(read('src/routes/tasks.tsx'), LOCKS.taskList)).toEqual([])
    expect(brokenClauses(read('src/hooks/useTaskOperationsPage.ts'), LOCKS.catalogHook)).toEqual([])
    for (const consumer of [
      'src/components/home/RunningTaskList.tsx',
      'src/components/home/RecentlyDoneList.tsx',
      'src/routes/scheduled.$id.tsx',
    ])
      expect(brokenClauses(read(consumer), LOCKS.summaryConsumer), consumer).toEqual([])
  })

  test('negative control: a source that breaks a clause is seen', () => {
    expect(blindClauses(LOCKS)).toEqual([])
  })
})
