// The account a page works with is decided in one place, `actorInForce` in hooks/useActor.ts (what it promises:
// tests/actor-in-force.test.tsx). Before that, twenty pages each had their own copy of the rule, and each copy dropped
// what a user was typing while `/api/auth/me` was asked for again. Four rules keep it that way:
//
//   1. `useActor()` does not tell a page that the account is being asked for. Its type says so (`ActorAnswer`), so
//      this one is the compiler's; the member list is pinned in tests/actor-in-force.test.tsx.
//   2. Nobody goes around it: the files that may name the query of `/me` itself are listed here.
//   3. A function that checks the account and then sends waits, before the check, for the answer that is on its way.
//      It would otherwise send on the answer before it.
//   4. A list that a dialog edits is read by that dialog only. After a reconnect it is read again unless something is
//      changed in it (src/lib/edited-list.ts), and a second reader would not know that.

import ts from 'typescript'
import { describe, expect, test } from 'vitest'
import { frontendParsedTsFiles } from './helpers/frontendSourceCorpus'

type Names = ReadonlySet<string>

function parse(text: string): ts.SourceFile {
  return ts.createSourceFile('page.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
}

function each(root: ts.Node, visit: (node: ts.Node) => void): void {
  visit(root)
  ts.forEachChild(root, (child) => each(child, visit))
}

function some(root: ts.Node, wanted: (node: ts.Node) => boolean): boolean {
  if (wanted(root)) return true
  return ts.forEachChild(root, (child) => some(child, wanted) || undefined) ?? false
}

// ---------------------------------------------------------------------------
// Rule 2
// ---------------------------------------------------------------------------

const THE_QUERY: Names = new Set(['meQueryOptions', 'ACTOR_QUERY_KEY'])
const BEING_ASKED: Names = new Set([
  'fetchStatus',
  'isFetching',
  'isRefetching',
  'isPaused',
  'isStale',
  'useIsFetching',
])

/** Who names the query itself, and what for. */
const MAY_NAME_THE_QUERY = {
  'components/account/AccountGitIdentityCard.tsx': 'writes the saved identity into the answer',
  'components/account/AccountSecurityPanel.tsx': 'takes the answer along to the new token',
  'components/account/AccountTokensPanel.tsx': 'writes the new list of tokens into the answer',
  'hooks/useActor.ts': 'holds it',
  'hooks/usePrivilegedNodes.ts': 'reads it where there may be no QueryClientProvider',
  'routes/settings.tsx': 'waits for the first answer before the page is built',
}

function namesTheQuery(ast: ts.SourceFile): boolean {
  const isText = (node: ts.Node | undefined, text: string) =>
    node !== undefined && ts.isStringLiteral(node) && node.text === text
  return some(
    ast,
    (node) =>
      (ts.isIdentifier(node) && THE_QUERY.has(node.text)) ||
      (ts.isArrayLiteralExpression(node) &&
        isText(node.elements[0], 'auth') &&
        isText(node.elements[1], 'me')),
  )
}

function looksWhetherAsked(ast: ts.SourceFile): number {
  let times = 0
  each(ast, (node) => {
    if (ts.isIdentifier(node) && BEING_ASKED.has(node.text)) times += 1
  })
  return times
}

describe('only the listed files name the query of /me, and none of them looks at whether it is being asked', () => {
  test('the list is complete and has nothing that is gone', () => {
    const files = frontendParsedTsFiles()
    expect(files.length).toBeGreaterThanOrEqual(300)
    const found = files.filter((file) => namesTheQuery(file.ast)).map((file) => file.file)
    expect(
      found.sort(),
      'A page asks useActorInForce(), usePermission() or useLastResolvedPermissions(), and a handler asks ' +
        'hasPermissionAtRequest() or currentActorAtRequest(). Only who writes the answer of /me, or waits for the ' +
        'first one, names its query: such a file is added to MAY_NAME_THE_QUERY with the reason.',
    ).toEqual(Object.keys(MAY_NAME_THE_QUERY).sort())
  })

  test('the one place that looks is the wait before a request', () => {
    const looking = frontendParsedTsFiles()
      .filter((file) => file.file in MAY_NAME_THE_QUERY)
      .map((file) => [file.file, looksWhetherAsked(file.ast)] as const)
      .filter(([, times]) => times > 0)
    expect(
      looking,
      'That the account is being asked for is no reason for a page to do anything; before a request, wait with ' +
        'authoritySettled(). If it is about another query of the same file, count it here.',
    ).toEqual([['hooks/useActor.ts', 1]])
  })

  test.each([
    'const me = useQuery(meQueryOptions(getToken())); const ready = me.fetchStatus === "idle"',
    'const asking = useIsFetching({ queryKey: ACTOR_QUERY_KEY }) > 0',
    'const key = [...ACTOR_QUERY_KEY, token]; client.getQueryState(key)',
    "client.isFetching({ queryKey: ['auth', 'me'] })",
  ])('a page that goes around is found: %s', (text) => {
    expect(namesTheQuery(parse(text))).toBe(true)
  })

  test.each([
    'const actor = useActor(); const ready = actor.status === "success"',
    'client.getQueryState(aclKey)?.fetchStatus',
    "useQuery({ queryKey: ['auth', 'methods'] })",
  ])('a page that does not is left alone: %s', (text) => {
    expect(namesTheQuery(parse(text))).toBe(false)
  })

  test('every way to look is counted', () => {
    expect(looksWhetherAsked(parse('const { isFetching } = me; me.fetchStatus; me.status'))).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// Rule 3
// ---------------------------------------------------------------------------

const CHECKS = ['hasPermissionAtRequest', 'currentActorAtRequest']
const READS: Names = new Set(['get', 'getBlob', 'getEvidenceRange'])

const calledName = (node: ts.Node): string | undefined =>
  !ts.isCallExpression(node)
    ? undefined
    : ts.isIdentifier(node.expression)
      ? node.expression.text
      : ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name.text
        : undefined

/** What a function says itself; a function inside it is looked at on its own. */
const saysItself = (root: ts.Node, names: Names): boolean =>
  (ts.isIdentifier(root) && names.has(root.text)) ||
  (ts.forEachChild(root, (child) =>
    ts.isFunctionLike(child) ? undefined : saysItself(child, names) || undefined,
  ) ??
    false)

/** What a name does when it is called: an arrow, one wrapped in `useCallback`, or one kept in a ref. */
function functionOf(value: ts.Node | undefined): ts.Node | undefined {
  if (value === undefined) return undefined
  if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) return value.body
  if (!ts.isCallExpression(value)) return undefined
  const given = value.arguments[0]
  if (calledName(value) === 'useCallback') return functionOf(given)
  return calledName(value) === 'useRef' ? given : undefined
}

function functionsOf(ast: ts.SourceFile): ReadonlyMap<string, readonly ts.Node[]> {
  const found = new Map<string, ts.Node[]>()
  each(ast, (node) => {
    const body = ts.isFunctionDeclaration(node)
      ? node.body
      : ts.isVariableDeclaration(node)
        ? functionOf(node.initializer)
        : undefined
    if (body === undefined) return
    const name = (node as ts.FunctionDeclaration | ts.VariableDeclaration).name?.getText(ast) ?? ''
    found.set(name, [...(found.get(name) ?? []), body])
  })
  return found
}

/** The functions of this file that stand for the check: a page puts its own conditions around it and calls that. */
function checkingNames(ast: ts.SourceFile, handedDown: readonly string[]): Names {
  const functions = functionsOf(ast)
  const checking = new Set([...CHECKS, ...handedDown])
  for (let before = -1; before !== checking.size; ) {
    before = checking.size
    for (const [name, bodies] of functions)
      if (bodies.some((body) => saysItself(body, checking))) checking.add(name)
  }
  return checking
}

/** Where a function itself waits for the answer, checks the account and sends. */
interface Steps {
  readonly waits: readonly number[]
  readonly checks: readonly number[]
  readonly sends: readonly number[]
}

function stepsOf(ast: ts.SourceFile, body: ts.Node, checking: Names, waiting: Names): Steps {
  const waits: number[] = []
  const checks: number[] = []
  const sends: number[] = []
  const callsOneThatWaits = (part: ts.Node): boolean =>
    waiting.has(calledName(part) ?? '') ||
    (ts.forEachChild(part, (child) =>
      ts.isFunctionLike(child) ? undefined : callsOneThatWaits(child) || undefined,
    ) ??
      false)
  const walk = (part: ts.Node): void => {
    if (ts.isFunctionLike(part)) return // looked at on its own
    if (ts.isAwaitExpression(part) && callsOneThatWaits(part.expression)) waits.push(part.pos)
    if (ts.isIdentifier(part) && checking.has(part.text)) checks.push(part.pos)
    if (
      ts.isCallExpression(part) &&
      ts.isPropertyAccessExpression(part.expression) &&
      part.expression.expression.getText(ast) === 'api' &&
      !READS.has(part.expression.name.text)
    )
      sends.push(part.pos)
    ts.forEachChild(part, walk)
  }
  walk(body)
  return { waits, checks, sends }
}

/** `authoritySettled`, and the functions of this file that wait for it before they check: awaiting one is the wait. */
function waitingNames(ast: ts.SourceFile, checking: Names): Names {
  const functions = functionsOf(ast)
  const waiting = new Set(['authoritySettled'])
  for (let before = -1; before !== waiting.size; ) {
    before = waiting.size
    for (const [name, bodies] of functions) {
      const all = bodies.every((body) => {
        const { waits, checks } = stepsOf(ast, body, checking, waiting)
        return waits.length > 0 && checks.every((check) => waits[0]! < check)
      })
      if (all) waiting.add(name)
    }
  }
  return waiting
}

interface CheckedRequest {
  readonly line: number
  readonly waits: boolean
}

/** The functions of this file that check the account and then send, and whether each one waits before the check. */
function checkedRequests(
  ast: ts.SourceFile,
  handedDown: readonly string[] = [],
): readonly CheckedRequest[] {
  const checking = checkingNames(ast, handedDown)
  const waiting = waitingNames(ast, checking)
  const requests = new Set(['mutationFn', 'queryFn'])
  each(ast, (node) => {
    if (
      ts.isPropertyAssignment(node) &&
      requests.has(node.name.getText(ast)) &&
      ts.isIdentifier(node.initializer)
    )
      requests.add(node.initializer.text)
  })
  const found: CheckedRequest[] = []
  each(ast, (node) => {
    if (!ts.isFunctionLike(node) || !('body' in node) || node.body === undefined) return
    const { waits, checks, sends: direct } = stepsOf(ast, node.body as ts.Node, checking, waiting)
    // What a mutation or a query does is a request, however it is sent.
    const sends = [...direct]
    const holder = node.parent
    const name =
      ts.isPropertyAssignment(holder) || ts.isVariableDeclaration(holder)
        ? holder.name
        : ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)
          ? node.name
          : undefined
    if (sends.length === 0 && name !== undefined && requests.has(name.getText(ast)))
      sends.push(node.end)
    const checked = sends.filter((send) => checks.some((check) => check < send))
    if (checked.length === 0) return
    found.push({
      line: ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1,
      waits: checked.every((send) =>
        waits.some((wait) => checks.some((check) => wait < check && check < send)),
      ),
    })
  })
  return found
}

/** A page hands the check to a dialog of its own: component → the names it has there. */
function checksHandedDown(ast: ts.SourceFile): ReadonlyMap<string, readonly string[]> {
  const checking = checkingNames(ast, [])
  const functions = functionsOf(ast)
  const found = new Map<string, string[]>()
  each(ast, (node) => {
    if (!ts.isJsxAttribute(node) || node.initializer === undefined) return
    const name = node.name.getText(ast)
    if (name.startsWith('on') || !ts.isJsxExpression(node.initializer)) return
    const given = node.initializer.expression
    const isCheck =
      given !== undefined && ts.isIdentifier(given)
        ? functions.has(given.text) && checking.has(given.text)
        : saysItself(functionOf(given) ?? node.name, checking)
    if (!isCheck) return
    const component = node.parent.parent.tagName.getText(ast)
    found.set(component, [...(found.get(component) ?? []), name])
  })
  return found
}

describe('a function that checks the account and then sends waits for the answer on its way', () => {
  const pages = frontendParsedTsFiles().filter((file) => file.file !== 'hooks/useActor.ts')
  const handedDown = new Map<string, readonly string[]>()
  for (const page of pages)
    for (const [component, names] of checksHandedDown(page.ast))
      handedDown.set(component, [...(handedDown.get(component) ?? []), ...names])
  const componentOf = (file: string) => file.replace(/^.*\//, '').replace(/\.tsx?$/, '')

  test('the dialogs that are handed the check are known, and each is a file of that name', () => {
    expect([...handedDown.keys()].sort()).toEqual(['BatchImportDialog', 'RepoGroupEditor'])
    for (const component of handedDown.keys())
      expect(pages.filter((page) => componentOf(page.file) === component)).toHaveLength(1)
  })

  test('all of them do', () => {
    const requests = pages.flatMap((page) =>
      checkedRequests(page.ast, handedDown.get(componentOf(page.file))).map((request) => ({
        at: page.file,
        ...request,
      })),
    )
    expect(requests.length).toBeGreaterThanOrEqual(30)
    expect(
      requests.filter((request) => !request.waits),
      'Put `await authoritySettled(queryClient)` before the check in the function at this line.',
    ).toEqual([])
  })

  const check = "if (!hasPermissionAtRequest(qc, 'users:write')) throw new Error('no')"
  const wait = 'await authoritySettled(qc)'
  test.each([
    [`useMutation({ mutationFn: async () => { ${check}; return post() } })`, [false]],
    [`useMutation({ mutationFn: async () => { ${wait}; ${check}; return post() } })`, [true]],
    [`useMutation({ async mutationFn() { ${check}; return post() } })`, [false]],
    [`useMutation({ mutationFn: async () => { ${check}; ${wait}; return post() } })`, [false]],
    [`useMutation({ mutationFn: async () => { authoritySettled(qc); ${check} } })`, [false]],
    [
      `useMutation({ mutationFn: async () => { start(); try { ${wait}; ${check} } finally { end() } } })`,
      [true],
    ],
    [`async function save() { ${check}; await api.put('/x') }`, [false]],
    [`async function save() { ${check}; ${wait}; ${check}; await api.put('/x') }`, [true]],
    [`async function save() { ${wait}; ${check}; await api.put('/x'); ${check} }`, [true]],
    [
      `async function send() { ${wait}; ${check}; return api.post('/x') }\nuseMutation({ mutationFn: send })`,
      [true],
    ],
    [
      `const send = async () => { ${check}; return post() }\nuseMutation({ mutationFn: send })`,
      [false],
    ],
    [
      `const mayWrite = () => session === now && hasPermissionAtRequest(qc, 'users:write')
       const guard = useCallback(() => { if (!mayWrite()) throw new Error('no') }, [])
       useMutation({ mutationFn: async () => { guard(); return api.post('/x') } })`,
      [false],
    ],
    [
      `const mayRef = useRef(mayWrite)
       const may = useCallback(() => mayRef.current(), [])
       const save = async () => { if (!may()) return; await api.post('/x') }`,
      [false],
    ],
    // One function that waits and checks, for several requests.
    [
      `const mayNow = async () => { ${wait}; return hasPermissionAtRequest(qc, 'users:write') }
       const save = async () => { if (!(await mayNow())) return; await api.post('/x') }`,
      [true],
    ],
    [
      `const mayNow = async () => { ${wait}; return hasPermissionAtRequest(qc, 'users:write') }
       const save = async () => { if (!mayNow()) return; await api.post('/x') }`,
      [false],
    ],
    [
      `const mayNow = async () => { ${check}; ${wait}; return true }
       const save = async () => { if (!(await mayNow())) return; await api.post('/x') }`,
      [false],
    ],
    [
      `async function save() { await Promise.all([authoritySettled(qc), draft.flush()]); ${check}; await api.put('/x') }`,
      [true],
    ],
    [
      `async function save() { await later(() => authoritySettled(qc)); ${check}; await api.put('/x') }`,
      [false],
    ],
  ] as const)('case %#: whether it waits is seen', (text, waits) => {
    // `mayWrite` is what a page would hand down.
    const requests = checkedRequests(parse(text), ['mayWrite'])
    expect(requests.map((request) => request.waits)).toEqual(waits)
  })

  test.each([
    `useMutation({ mutationFn: () => api.post('/x'), onSuccess: () => { ${check} } })`,
    `const save = useMutation({ mutationFn: async () => { ${wait}; ${check}; return api.post('/x') } })
     const other = useMutation({ mutationFn: async () => { save.reset(); return api.post('/y') } })
     const reset = () => save.reset()`,
    `const open = () => { ${check}; setOpen(true) }`,
    `const load = async () => { ${check}; return api.get('/x') }`,
  ])(
    'case %#: what sends nothing after a check, or checks nothing itself, is left alone',
    (text) => {
      expect(checkedRequests(parse(text)).filter((request) => !request.waits)).toEqual([])
    },
  )
})

// ---------------------------------------------------------------------------
// Rule 4
// ---------------------------------------------------------------------------

const EDITED_LISTS: Names = new Set(['acl', 'task-members', 'employee-case-members'])

/** By the name of its query, or by the function that makes it. */
const namesAnEditedList = (ast: ts.SourceFile): boolean =>
  some(
    ast,
    (node) =>
      (ts.isArrayLiteralExpression(node) &&
        node.elements[0] !== undefined &&
        ts.isStringLiteral(node.elements[0]) &&
        EDITED_LISTS.has(node.elements[0].text)) ||
      (ts.isIdentifier(node) && node.text === 'CASE_MEMBERS_QUERY_KEY') ||
      (ts.isPropertyAccessExpression(node) &&
        node.expression.getText(ast) === 'TASK_QUERY_KEYS' &&
        node.name.text === 'members'),
  )

describe('a list that a dialog edits', () => {
  test('is read by that dialog only', () => {
    const found = frontendParsedTsFiles().filter((file) => namesAnEditedList(file.ast))
    expect(
      found.map((file) => file.file).sort(),
      'A list that a dialog edits is not read again while something is changed in it (src/lib/edited-list.ts). A ' +
        'second reader would do that, and the change would be lost: give it a query of its own, as ' +
        'TASK_QUERY_KEYS.membersPage.',
    ).toEqual([
      'components/AclPanel.tsx',
      'components/digital-employees/CaseMembersDialogButton.tsx',
      'components/tasks/TaskMembersPanel.tsx',
      'lib/edited-list.ts',
      'lib/query-keys.ts',
    ])
  })

  test.each([
    ["useQuery({ queryKey: ['acl', url, revision] })", true],
    ['useQuery({ queryKey: TASK_QUERY_KEYS.members(id, revision) })', true],
    ['useQuery({ queryKey: CASE_MEMBERS_QUERY_KEY(id, revision) })', true],
    ['useQuery({ queryKey: TASK_QUERY_KEYS.membersPage(id, revision) })', false],
    ["useQuery({ queryKey: ['task-members-page', id] })", false],
  ])('a second reader is found: %s', (text, found) => {
    expect(namesAnEditedList(parse(text))).toBe(found)
  })
})
