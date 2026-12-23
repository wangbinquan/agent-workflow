// RFC-246 — the three operational lists must keep sharing one chrome instead
// of drifting back into three route-private toolbars.

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, test } from 'vitest'
import { blindClauses, brokenClauses, type SourceLock } from '../../shared/tests/helpers/sourceLock'

const read = (path: string) =>
  readFileSync(resolve(import.meta.dirname, '..', 'src', path), 'utf-8')

const PAGE: SourceLock = {
  says: [
    'className="operations-surface"',
    'className="operations-surface__header"',
    '<OperationsToolbar<',
  ],
}
const MOBILE_LABEL = 'className="operations-table__mobile-label"'

const LOCKS = {
  'routes/tasks.tsx': PAGE,
  'routes/scheduled.tsx': { says: [...PAGE.says!, MOBILE_LABEL] },
  'routes/repos.tsx': {
    says: [...PAGE.says!, MOBILE_LABEL, 'item.urlRedacted'],
    // Repos never fabricates detail navigation or raw URL rendering.
    never: [
      'OperationsChevronIcon',
      'shouldRowNavigate',
      [/\bitem\.url\b/, '<code>{item.url}</code>'],
    ],
  },
  'components/operations/OperationsToolbar.tsx': {
    says: ['<Segmented<V>', '<TextInput', 'className="list-view-switch"'],
    never: ['<input'],
  },
  // Task operations and the Memory library share one view-switch chrome.
  'components/memory/MemoryAllList.tsx': {
    says: ['className="page-filter memory-all__filter"', 'className="list-view-switch"'],
  },
} satisfies Record<string, SourceLock>

const STYLES = {
  // Scheduled and repos rows keep the 56px desktop density target.
  density: {
    says: [
      /\.operations-table tbody tr\s*\{[^}]*min-height:\s*56px/,
      // 实现门 P1-8:/repos 的密度随窗口化搬到了 .repo-operations__row,上面那条
      // `tbody tr` 正则从此只覆盖 /scheduled——删掉 repos 的密度这条测试照样绿。
      /\.repo-operations__row\s*\{[^}]*min-height:\s*56px/,
      // 表头在 scroller 外、行在 scroller 内 ⇒ 必须预留滚动条槽,否则错位。
      /\.repo-operations__list\s*\{[^}]*scrollbar-gutter:\s*stable/,
      /\.scheduled-operations__row\s*\{[^}]*cursor:\s*pointer/,
      /\.operations-toolbar__count\s*\{[^}]*opacity:\s*1/,
    ],
    never: [
      [
        /\.repo-operations__row\s*\{[^}]*cursor:\s*pointer/,
        '.repo-operations__row { min-height: 56px; cursor: pointer; }',
      ],
    ],
  },
  viewSwitch: {
    says: [
      /\.list-view-switch\s*\{[^}]*background:\s*transparent/,
      /\.page-filter\s*\{[^}]*margin-bottom:\s*var\(--space-4\)/,
      /\.list-view-switch \.segmented__option--active,[\s\S]*?background:\s*color-mix\(in srgb, var\(--accent\) 12%, transparent\)/,
    ],
  },
  // Mobile reflows the same table rows and suppresses horizontal scrolling.
  mobile: {
    says: [
      /\.operations-surface \.table-viewport__scroller\s*\{[^}]*overflow-x:\s*clip/,
      /\.operations-surface \.table-viewport__scroller > \.operations-table\s*\{[^}]*min-width:\s*0/,
      /@media \(max-width:\s*720px\)[\s\S]*\.operations-table thead/,
      /\.scheduled-operations__row\s*\{[^}]*grid-template-areas:/,
      /\.repo-operations__row\s*\{[^}]*grid-template-areas:/,
      'grid-template-columns: repeat(2, minmax(0, 1fr));',
      /\.scheduled-operations__owner \.owner-label__display\s*\{[^}]*overflow-wrap:\s*anywhere/,
      /@media \(max-width: 720px\)[\s\S]*?\.operations-table__mobile-label \{[\s\S]*?display: block;/,
    ],
  },
} satisfies Record<string, SourceLock>

describe('RFC-246 shared operations surfaces', () => {
  test.each(Object.entries(LOCKS))('%s uses the shared chrome', (path, lock) => {
    expect(brokenClauses(read(path), lock)).toEqual([])
  })

  test.each(Object.entries(STYLES))('styles.css: %s', (_name, lock) => {
    expect(brokenClauses(read('styles.css'), lock)).toEqual([])
  })

  test('negative control: a source that breaks a clause is seen', () => {
    expect(blindClauses({ ...LOCKS, ...STYLES })).toEqual([])
  })
})
