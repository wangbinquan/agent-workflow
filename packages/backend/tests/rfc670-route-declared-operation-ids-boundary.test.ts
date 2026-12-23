// RFC-670 — MCP 绑定的 75 个普通路由操作的 id 由 owner 在路由处声明（RFC-294 S18 第三步之一）。
//
// 为什么存在：此前这 75 个 id（当时的形态名是 `compatibility`）只在 `platform/mcp/operationBindings.ts` 加载时声明；路由先注册
// 就会给同一路由合成 `legacy-http.*`，绑定表随后加载即抛“already bound to operation legacy-http…”。生产不出事只因
// `src/server.ts` 先 import MCP 服务端，用例靠共享应用池的预加载（`tests/helpers/sharedPoolReset.ts`）复现这个顺序。
// 现在路由元数据带 owner 的纯值引用（`httpOperationRef`），`registerRoute` 在投影前声明它，谁先加载都一样；预加载已删。
//
// 锁五件事：
// ① 归属（AST，覆盖 `packages/backend/src` 全部源文件）：下面冻结的 75 行（路由文件、方法、路径、id）各由恰一条
//    `registerRoute` 元数据经 `operation` 声明，引用解析到的 id / 方法 / 路径与元数据逐字相同；没有别的路由元数据带引用。
// ② 引用文件：`httpOperationRef(` 只在 8 个 owner 引用文件里调用（各在 owner 的入站目录；RFC-719 起 development-automation
//    也在 `inbound/http`，`infrastructure/http` 不再允许），每个引用恰被一条路由用到，路由文件只从同目录的 `./operationRefs` 取引用。
// ③ 加载顺序（真实挂载 14 个路由文件，桩依赖）：先挂路由再声明绑定表、先声明绑定表再挂路由，操作目录逐项相同，且 75 个
//    声明为 `route`、kind 随方法；构造引用不写目录。
// ④ 负对照：引用与元数据方法 / 路径不符抛 RouteMetaError；路由已绑别的 id、id 已绑别的路由抛 OperationCatalogError；
//    带 / 不带引用的同一路由重复声明抛 RouteMetaError；路由缺引用时先挂路由，绑定表随后声明即抛（复现 HEAD 的顺序依赖）；
//    ①② 的判据认得出伪造的缺引用、平台内引用与跨目录引用。
// ⑤ 绑定表的 75 个声明与冻结名单逐字相同；MCP 工具引用的普通路由操作 id 都在名单里（工具分派不变）。
//
// 覆盖范围（C12）：①② 扫 `packages/backend/src` 全部 `.ts`；③④ 只挂下面 14 个路由文件，不建数据库。
//
// RFC-719（S21 第一步）：13 个跨 owner 的 `collaboration.*` 兼容 id 改为其 owner 的前缀（工作组房间 8 个 → `task-execution.*`，
// 融合 5 个 → `knowledge-evolution.*`，名字其余部分不变；下面冻结的行只改这 13 个 id），前缀归属由 RFC-719 守卫的前缀登记表锁定。
//
// RFC-672（S18 第三步之二）删了绑定表：MCP 工具与资源 kind 由 owner 在 `inbound/mcp/` 定义、取同模块的引用，bootstrap 汇总。
// 本守卫随之改三处：② 的“只从同目录取引用”只管路由文件（`*Routes.ts`），MCP 贡献文件与 bootstrap 的取用由 RFC-672 守卫管；
// resource-catalog 引用文件里 30 个描述符引用（MCP 资源 kind 用）不挂路由、用 0 次；③⑤ 的“绑定表”换成汇总后的 MCP 面
// （冻结的 75 行由路由声明；工具与 kind 的普通路由引用 = 冻结的 75 行，其余是 30 个描述符 id）。
//
// RFC-734（RFC-733 §1.2）：普通路由操作是常驻形态，改名 `route`，路由推导的 id 前缀 `legacy-http.` 改为 `http.`。名单从此只减不增：
// 一个操作多出一个入站适配器（MCP 工具、CLI）时由 owner 写描述符，不再往这里加行；改成描述符的操作删掉它的行（⑥）。

import { beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { Hono } from 'hono'
import ts from 'typescript'
import { RouteMetaError, type RouteMeta } from '@/platform/http/routeRegistry'
import { useScopedRouteRegistry } from './helpers/scopedRouteRegistry'
import {
  captureOperationCatalogForTests,
  declareHttpOperation,
  httpOperationRef,
  lookupDeclaredHttpOperationById,
  OperationCatalogError,
  operationDependencies,
  restoreOperationCatalogForTests,
  type DeclaredHttpOperation,
  type OperationCatalogTestCheckpoint,
} from '@/platform/operations/catalog'
import type { HttpOperationRef } from '@/platform/operations/contracts'
import { MCP_TOOL_SURFACE } from './helpers/mcpToolSurface'
import { mountTaskRoutes } from '@/modules/task-execution/inbound/http/taskRoutes'
import { mountReviewRoutes } from '@/modules/collaboration/inbound/http/reviewRoutes'
import { mountClarifyRoutes } from '@/modules/collaboration/inbound/http/clarifyRoutes'
import { mountTaskQuestionRoutes } from '@/modules/collaboration/inbound/http/taskQuestionRoutes'
import { mountTaskClarifyDirectiveRoutes } from '@/modules/collaboration/inbound/http/taskClarifyDirectiveRoutes'
import { mountWorkgroupTaskRoutes } from '@/modules/task-execution/inbound/http/workgroupTaskRoutes'
import { mountFusionRoutes } from '@/modules/knowledge-evolution/inbound/http/fusionRoutes'
import { mountRepoRoutes } from '@/modules/source-control/inbound/http/repoRoutes'
import { mountCachedRepoRoutes } from '@/modules/source-control/inbound/http/cachedRepoRoutes'
import { mountRepoGroupRoutes } from '@/modules/source-control/inbound/http/repoGroupRoutes'
import { mountScheduledTaskRoutes } from '@/modules/integration/inbound/http/scheduledTaskRoutes'
import { mountCapabilityTemplateRoutes } from '@/modules/development-automation/inbound/http/capabilityTemplateRoutes'
import { mountMemoryRoutes } from '@/modules/memory/inbound/http/memoryRoutes'
import { mountGraphDesignRoutes } from '@/modules/development-automation/inbound/http/graphDesignRoutes'

const SRC = resolve(import.meta.dir, '..', 'src')
const srcRelative = (path: string): string => relative(SRC, path).replaceAll('\\', '/')

const TASKS = 'modules/task-execution/inbound/http/taskRoutes.ts'
const REVIEWS = 'modules/collaboration/inbound/http/reviewRoutes.ts'
const CLARIFY = 'modules/collaboration/inbound/http/clarifyRoutes.ts'
const QUESTIONS = 'modules/collaboration/inbound/http/taskQuestionRoutes.ts'
const DIRECTIVES = 'modules/collaboration/inbound/http/taskClarifyDirectiveRoutes.ts'
// RFC-678: the workgroup task routes moved with the room into task-execution (ids unchanged then); RFC-719 gave their
// ids task-execution's prefix.
const WORKGROUP_TASKS = 'modules/task-execution/inbound/http/workgroupTaskRoutes.ts'
const FUSIONS = 'modules/knowledge-evolution/inbound/http/fusionRoutes.ts'
const REPOS = 'modules/source-control/inbound/http/repoRoutes.ts'
const CACHED_REPOS = 'modules/source-control/inbound/http/cachedRepoRoutes.ts'
const REPO_GROUPS = 'modules/source-control/inbound/http/repoGroupRoutes.ts'
const SCHEDULES = 'modules/integration/inbound/http/scheduledTaskRoutes.ts'
const TEMPLATES = 'modules/development-automation/inbound/http/capabilityTemplateRoutes.ts'
const MEMORIES = 'modules/memory/inbound/http/memoryRoutes.ts'
const GRAPH_DESIGNS = 'modules/development-automation/inbound/http/graphDesignRoutes.ts'

/**
 * The 75 plain route operations MCP tools bind: route file, method, path, id — byte-identical to HEAD `f431a338`'s
 * binding table but for the 13 ids RFC-719 gave their owners' prefix (`collaboration.*` → `task-execution.*` /
 * `knowledge-evolution.*`). RFC-734: the list only shrinks. An operation a new tool needs gets a descriptor from its
 * owner; an operation that got one loses its row here.
 */
const PLAIN_OPERATIONS: ReadonlyArray<readonly [string, string, string, string]> = [
  [TASKS, 'POST', '/api/tasks', 'task-execution.launch-task.v1'],
  [TASKS, 'GET', '/api/tasks/:id', 'task-execution.get-task.v1'],
  [TASKS, 'GET', '/api/tasks', 'task-execution.list-tasks.v1'],
  [TASKS, 'GET', '/api/tasks/:id/children', 'task-execution.list-task-children.v1'],
  [TASKS, 'GET', '/api/tasks/:id/diff', 'task-execution.get-task-diff.v1'],
  [TASKS, 'GET', '/api/tasks/:id/node-runs', 'task-execution.list-node-runs.v1'],
  [TASKS, 'POST', '/api/tasks/:id/cancel', 'task-execution.cancel-task.v1'],
  [TASKS, 'POST', '/api/tasks/:id/nodes/:nodeRunId/retry', 'task-execution.retry-node.v1'],
  [TASKS, 'POST', '/api/tasks/:id/resume', 'task-execution.resume-task.v1'],
  [TASKS, 'POST', '/api/tasks/:id/diagnose', 'task-execution.diagnose-task.v1'],
  [TASKS, 'GET', '/api/tasks/:id/alerts', 'task-execution.list-task-alerts.v1'],
  [TASKS, 'POST', '/api/tasks/:id/alerts/:alertId/repair', 'task-execution.repair-task-alert.v1'],
  [
    TASKS,
    'GET',
    '/api/tasks/:id/alerts/:alertId/repair-options',
    'task-execution.list-alert-repair-options.v1',
  ],
  [TASKS, 'DELETE', '/api/tasks/:id', 'task-execution.delete-task.v1'],
  [REVIEWS, 'GET', '/api/reviews', 'collaboration.list-reviews.v1'],
  [REVIEWS, 'GET', '/api/reviews/:nodeRunId', 'collaboration.get-review.v1'],
  [
    REVIEWS,
    'GET',
    '/api/reviews/:nodeRunId/versions/:versionId',
    'collaboration.get-review-document.v1',
  ],
  [REVIEWS, 'GET', '/api/reviews/:nodeRunId/versions', 'collaboration.list-review-versions.v1'],
  [REVIEWS, 'GET', '/api/reviews/:nodeRunId/rounds', 'collaboration.list-review-rounds.v1'],
  [REVIEWS, 'POST', '/api/reviews/:nodeRunId/comments', 'collaboration.add-review-comment.v1'],
  [
    REVIEWS,
    'PATCH',
    '/api/reviews/:nodeRunId/comments/:commentId',
    'collaboration.update-review-comment.v1',
  ],
  [
    REVIEWS,
    'DELETE',
    '/api/reviews/:nodeRunId/comments/:commentId',
    'collaboration.delete-review-comment.v1',
  ],
  [
    REVIEWS,
    'PATCH',
    '/api/reviews/:nodeRunId/documents/:docVersionId/selection',
    'collaboration.set-review-selection.v1',
  ],
  [REVIEWS, 'POST', '/api/reviews/:nodeRunId/decision', 'collaboration.submit-review.v1'],
  [CLARIFY, 'GET', '/api/clarify', 'collaboration.list-clarify-rounds.v1'],
  [CLARIFY, 'GET', '/api/clarify/:nodeRunId', 'collaboration.get-clarify-round.v1'],
  [CLARIFY, 'POST', '/api/clarify/:nodeRunId/answers', 'collaboration.answer-clarify-round.v1'],
  [CLARIFY, 'PUT', '/api/clarify/:nodeRunId/draft', 'collaboration.save-clarify-draft.v1'],
  [QUESTIONS, 'GET', '/api/tasks/:id/questions', 'collaboration.list-task-questions.v1'],
  [QUESTIONS, 'POST', '/api/tasks/:id/questions/manual', 'collaboration.raise-task-question.v1'],
  [
    QUESTIONS,
    'POST',
    '/api/tasks/:id/questions/:entryId/confirm',
    'collaboration.confirm-task-question.v1',
  ],
  [
    QUESTIONS,
    'POST',
    '/api/tasks/:id/questions/:entryId/reassign',
    'collaboration.reassign-task-question.v1',
  ],
  [
    QUESTIONS,
    'POST',
    '/api/tasks/:id/questions/:entryId/stage',
    'collaboration.stage-task-question.v1',
  ],
  [
    QUESTIONS,
    'POST',
    '/api/tasks/:id/questions/dispatch',
    'collaboration.dispatch-task-questions.v1',
  ],
  [
    DIRECTIVES,
    'GET',
    '/api/tasks/:id/clarify-directives',
    'collaboration.list-clarify-directives.v1',
  ],
  [
    DIRECTIVES,
    'POST',
    '/api/tasks/:id/nodes/:nodeId/clarify-directive',
    'collaboration.set-clarify-directive.v1',
  ],
  [
    WORKGROUP_TASKS,
    'GET',
    '/api/workgroup-tasks/pending',
    'task-execution.list-pending-workgroups.v1',
  ],
  [
    WORKGROUP_TASKS,
    'GET',
    '/api/workgroup-tasks/:taskId/room',
    'task-execution.get-workgroup-room.v1',
  ],
  [
    WORKGROUP_TASKS,
    'POST',
    '/api/workgroup-tasks/:taskId/messages',
    'task-execution.post-workgroup-message.v1',
  ],
  [
    WORKGROUP_TASKS,
    'POST',
    '/api/workgroup-tasks/:taskId/confirm',
    'task-execution.confirm-workgroup-step.v1',
  ],
  [
    WORKGROUP_TASKS,
    'POST',
    '/api/workgroup-tasks/:taskId/dw-confirm',
    'task-execution.confirm-dynamic-workflow.v1',
  ],
  [
    WORKGROUP_TASKS,
    'POST',
    '/api/workgroup-tasks/:taskId/dw-save-as-workflow',
    'task-execution.save-dynamic-workflow.v1',
  ],
  [
    WORKGROUP_TASKS,
    'POST',
    '/api/workgroup-tasks/:taskId/assignments/:id/deliver',
    'task-execution.deliver-workgroup-assignment.v1',
  ],
  [
    WORKGROUP_TASKS,
    'POST',
    '/api/workgroup-tasks/:taskId/assignments/:id/cancel',
    'task-execution.cancel-workgroup-assignment.v1',
  ],
  [FUSIONS, 'GET', '/api/fusions', 'knowledge-evolution.list-fusions.v1'],
  [FUSIONS, 'GET', '/api/fusions/:id', 'knowledge-evolution.get-fusion.v1'],
  [FUSIONS, 'POST', '/api/fusions/:id/approve', 'knowledge-evolution.approve-fusion.v1'],
  [FUSIONS, 'POST', '/api/fusions/:id/reject', 'knowledge-evolution.reject-fusion.v1'],
  [FUSIONS, 'POST', '/api/fusions/:id/cancel', 'knowledge-evolution.cancel-fusion.v1'],
  [REPOS, 'GET', '/api/repos/refs', 'source-control.list-repo-refs.v1'],
  [CACHED_REPOS, 'GET', '/api/cached-repos', 'source-control.list-cached-repos.v1'],
  [CACHED_REPOS, 'POST', '/api/cached-repos/batch-import', 'source-control.import-cached-repos.v1'],
  [CACHED_REPOS, 'DELETE', '/api/cached-repos/:id', 'source-control.delete-cached-repo.v1'],
  [REPO_GROUPS, 'GET', '/api/repo-groups', 'source-control.list-repo-groups.v1'],
  [REPO_GROUPS, 'GET', '/api/repo-groups/:id', 'source-control.get-repo-group.v1'],
  [REPO_GROUPS, 'POST', '/api/repo-groups', 'source-control.create-repo-group.v1'],
  [REPO_GROUPS, 'PUT', '/api/repo-groups/:id', 'source-control.update-repo-group.v1'],
  [REPO_GROUPS, 'DELETE', '/api/repo-groups/:id', 'source-control.delete-repo-group.v1'],
  [SCHEDULES, 'GET', '/api/scheduled-tasks', 'scheduled-task.list-scheduled-tasks.v1'],
  [SCHEDULES, 'GET', '/api/scheduled-tasks/:id', 'scheduled-task.get-scheduled-task.v1'],
  [SCHEDULES, 'POST', '/api/scheduled-tasks', 'scheduled-task.create-scheduled-task.v1'],
  [SCHEDULES, 'PUT', '/api/scheduled-tasks/:id', 'scheduled-task.update-scheduled-task.v1'],
  [SCHEDULES, 'DELETE', '/api/scheduled-tasks/:id', 'scheduled-task.delete-scheduled-task.v1'],
  [
    TEMPLATES,
    'GET',
    '/api/capability-templates',
    'capability-catalog.list-capability-templates.v1',
  ],
  [
    TEMPLATES,
    'GET',
    '/api/capability-templates/:id',
    'capability-catalog.get-capability-template.v1',
  ],
  [
    TEMPLATES,
    'POST',
    '/api/capability-templates',
    'capability-catalog.create-capability-template.v1',
  ],
  [
    TEMPLATES,
    'PUT',
    '/api/capability-templates/:id',
    'capability-catalog.update-capability-template.v1',
  ],
  [
    TEMPLATES,
    'DELETE',
    '/api/capability-templates/:id',
    'capability-catalog.delete-capability-template.v1',
  ],
  [MEMORIES, 'GET', '/api/memories', 'memory.list-memories.v1'],
  [MEMORIES, 'GET', '/api/memories/facets', 'memory.list-memory-facets.v1'],
  [MEMORIES, 'GET', '/api/memories/:id', 'memory.get-memory.v1'],
  [MEMORIES, 'POST', '/api/memories', 'memory.create-memory.v1'],
  [MEMORIES, 'PATCH', '/api/memories/:id', 'memory.update-memory.v1'],
  [MEMORIES, 'DELETE', '/api/memories/:id', 'memory.delete-memory.v1'],
  [
    GRAPH_DESIGNS,
    'POST',
    '/api/development-designs/:id/proposals/:proposalId/limitation-review',
    'development-automation.review-graph-limitations.v1',
  ],
]

/** The 8 owner ref files, each in its owner's inbound directory (RFC-719 moved development-automation's there). */
const REF_FILES = [
  'modules/collaboration/inbound/http/operationRefs.ts',
  'modules/development-automation/inbound/http/operationRefs.ts',
  'modules/integration/inbound/http/operationRefs.ts',
  'modules/knowledge-evolution/inbound/http/operationRefs.ts',
  'modules/memory/inbound/http/operationRefs.ts',
  'modules/resource-catalog/inbound/http/operationRefs.ts',
  'modules/source-control/inbound/http/operationRefs.ts',
  'modules/task-execution/inbound/http/operationRefs.ts',
] as const

/** RFC-672: the 30 descriptor-backed catalog operations (six kinds × five verbs) Resource Catalog's MCP kinds bind. */
const DESCRIPTOR_REF = /^(?:agent|skill|mcp|plugin|workflow|workgroup)-catalog\.[a-z-]+\.v1$/

const ALLOWED_REF_FILE = /^modules\/[a-z0-9-]+\/inbound\/(?:http\/)?operationRefs\.ts$/

// ---------------------------------------------------------------------------
// ①② source facts (AST)

interface RouteRefSite {
  readonly file: string
  readonly method: string | null
  readonly path: string | null
  /** The `operation` expression's text, e.g. `TASK_OPERATION_REFS.taskGet`. */
  readonly ref: string
}

interface RefDefinition {
  readonly file: string
  readonly container: string | null
  readonly key: string | null
  readonly id: string | null
  readonly method: string | null
  readonly path: string | null
}

interface SourceFacts {
  readonly routeRefs: RouteRefSite[]
  readonly definitions: RefDefinition[]
  /** `<file> <local name> <specifier>` for each named import of a `*_OPERATION_REFS` container. */
  readonly refImports: string[]
}

const parse = (path: string, text: string): ts.SourceFile =>
  ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)

function stringProperty(literal: ts.ObjectLiteralExpression, name: string): string | null {
  for (const property of literal.properties) {
    if (
      ts.isPropertyAssignment(property) &&
      ts.isIdentifier(property.name) &&
      property.name.text === name &&
      ts.isStringLiteralLike(property.initializer)
    )
      return property.initializer.text
  }
  return null
}

function calleeIs(node: ts.CallExpression, name: string): boolean {
  return ts.isIdentifier(node.expression) && node.expression.text === name
}

function sourceFacts(file: string, text: string): SourceFacts {
  const source = parse(file, text)
  const facts: SourceFacts = { routeRefs: [], definitions: [], refImports: [] }
  for (const statement of source.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.importClause?.namedBindings !== undefined &&
      ts.isNamedImports(statement.importClause.namedBindings)
    )
      for (const element of statement.importClause.namedBindings.elements)
        if (/_OPERATION_REFS$/.test(element.name.text))
          facts.refImports.push(`${file} ${element.name.text} ${statement.moduleSpecifier.text}`)
  }
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && calleeIs(node, 'registerRoute')) {
      const meta = node.arguments[1]
      if (meta !== undefined && ts.isObjectLiteralExpression(meta)) {
        const operation = meta.properties.find(
          (property) =>
            (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
            ts.isIdentifier(property.name) &&
            property.name.text === 'operation',
        )
        if (operation !== undefined)
          facts.routeRefs.push({
            file,
            method: stringProperty(meta, 'method'),
            path: stringProperty(meta, 'path'),
            ref: ts.isPropertyAssignment(operation)
              ? operation.initializer.getText(source)
              : operation.getText(source),
          })
      }
    }
    if (ts.isCallExpression(node) && calleeIs(node, 'httpOperationRef')) {
      const input = node.arguments[0]
      const literal = input !== undefined && ts.isObjectLiteralExpression(input) ? input : null
      let key: string | null = null
      let container: string | null = null
      for (let cursor: ts.Node = node.parent; cursor !== undefined; cursor = cursor.parent) {
        if (key === null && ts.isPropertyAssignment(cursor) && ts.isIdentifier(cursor.name))
          key = cursor.name.text
        if (ts.isVariableDeclaration(cursor) && ts.isIdentifier(cursor.name)) {
          container = cursor.name.text
          break
        }
        if (ts.isSourceFile(cursor)) break
      }
      facts.definitions.push({
        file,
        container,
        key,
        id: literal === null ? null : stringProperty(literal, 'id'),
        method: literal === null ? null : stringProperty(literal, 'method'),
        path: literal === null ? null : stringProperty(literal, 'path'),
      })
    }
    node.forEachChild(visit)
  }
  visit(source)
  return facts
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory()
      ? walk(path)
      : /\.ts$/.test(name) && !name.endsWith('.d.ts')
        ? [path]
        : []
  })
}

/** Route ref sites resolved against the ref definitions of the file each route file imports its container from. */
function resolveRouteRefs(
  facts: SourceFacts,
): Array<RouteRefSite & { readonly resolved: RefDefinition | null }> {
  const importOf = new Map<string, string>()
  for (const entry of facts.refImports) {
    const [file, local, specifier] = entry.split(' ') as [string, string, string]
    const target = specifier.startsWith('.')
      ? join(dirname(file), specifier).replaceAll('\\', '/')
      : specifier.replace(/^@\//, '')
    importOf.set(`${file} ${local}`, `${target}.ts`)
  }
  return facts.routeRefs.map((site) => {
    const match = /^([A-Z0-9_]+)\.([A-Za-z0-9]+)$/.exec(site.ref)
    if (match === null) return { ...site, resolved: null }
    const definitionFile = importOf.get(`${site.file} ${match[1]}`)
    const resolved =
      facts.definitions.find(
        (definition) =>
          definition.file === definitionFile &&
          definition.container === match[1] &&
          definition.key === match[2],
      ) ?? null
    return { ...site, resolved }
  })
}

function merge(all: ReadonlyArray<SourceFacts>): SourceFacts {
  return {
    routeRefs: all.flatMap((facts) => facts.routeRefs),
    definitions: all.flatMap((facts) => facts.definitions),
    refImports: all.flatMap((facts) => facts.refImports),
  }
}

/**
 * How many rows the list has and which ids they name, as RFC-734 froze it. A row leaves when its operation gets a
 * descriptor; then lower the number and renew the digest. No row joins or takes another's place.
 */
const FROZEN_LIST = {
  rows: 75,
  ids: 'c0b200207bc75a48aa23c9dceb243fdfde38598704e4ee2d801b9d60009a3a56',
}

/** ⑥ What is wrong with the list itself: another length or other ids than the frozen ones, or an id twice. */
function frozenListProblems(
  rows: ReadonlyArray<readonly [string, string, string, string]>,
): string[] {
  const problems: string[] = []
  const ids = createHash('sha256')
    .update(
      rows
        .map(([, , , id]) => `${id}\n`)
        .sort()
        .join(''),
    )
    .digest('hex')
  if (rows.length !== FROZEN_LIST.rows || ids !== FROZEN_LIST.ids)
    problems.push(
      `the plain route operations bound by MCP tools changed (${rows.length} rows, ${FROZEN_LIST.rows} frozen, ids ${ids}): ` +
        'a row may only leave, and a new operation needs a descriptor from its owner',
    )
  const seen = new Set<string>()
  for (const [, , , id] of rows) {
    if (seen.has(id)) problems.push(`${id}: listed twice`)
    seen.add(id)
  }
  return problems
}

/** Ownership problems: every frozen row declared by exactly one route of its file, nothing else, refs resolve exactly. */
function ownershipProblems(facts: SourceFacts): string[] {
  const problems: string[] = []
  const sites = resolveRouteRefs(facts)
  for (const [file, method, path, id] of PLAIN_OPERATIONS) {
    const matching = sites.filter(
      (site) => site.file === file && site.method === method && site.path === path,
    )
    if (matching.length !== 1) {
      problems.push(`${id}: ${matching.length} route metas in ${file} carry its ref`)
      continue
    }
    const resolved = matching[0]!.resolved
    if (resolved === null) {
      problems.push(`${id}: ${matching[0]!.ref} does not resolve to an owner ref`)
      continue
    }
    if (resolved.id !== id || resolved.method !== method || resolved.path !== path)
      problems.push(
        `${id}: ${matching[0]!.ref} names ${resolved.method} ${resolved.path} ${resolved.id}`,
      )
  }
  const frozen = new Set(PLAIN_OPERATIONS.map(([file, m, p]) => `${file} ${m} ${p}`))
  for (const site of sites)
    if (!frozen.has(`${site.file} ${site.method} ${site.path}`))
      problems.push(`unexpected ref on ${site.file} ${site.method} ${site.path}: ${site.ref}`)
  return problems.sort()
}

/** Ref-file problems: refs only in the allowed owner files, each used once, routes import refs only from `./operationRefs`. */
function refFileProblems(facts: SourceFacts): string[] {
  const problems: string[] = []
  for (const definition of facts.definitions) {
    if (!ALLOWED_REF_FILE.test(definition.file))
      problems.push(`httpOperationRef called outside an owner ref file: ${definition.file}`)
  }
  const used = resolveRouteRefs(facts)
    .map((site) => site.resolved)
    .filter((definition): definition is RefDefinition => definition !== null)
  for (const definition of facts.definitions) {
    const uses = used.filter((candidate) => candidate === definition).length
    // RFC-672: the descriptor refs an MCP resource kind binds are declared by `registerOperationRoute`, not by route
    // metadata — no route carries them.
    const expected = DESCRIPTOR_REF.test(definition.id ?? '') ? 0 : 1
    if (uses !== expected)
      problems.push(
        `${definition.file} ${definition.container}.${definition.key}: used by ${uses} routes`,
      )
  }
  for (const entry of facts.refImports) {
    const [file, local, specifier] = entry.split(' ') as [string, string, string]
    if (/OPERATION_REFS/.test(local) && /Routes\.ts$/.test(file) && specifier !== './operationRefs')
      problems.push(`${file} takes ${local} from ${specifier}, not its own ./operationRefs`)
  }
  return problems.sort()
}

describe('RFC-670 ①② —— 普通路由操作的 id 由 owner 路由声明，引用在 owner 的入站目录', () => {
  const files = walk(SRC)
  const facts = merge(
    files.map((path) => sourceFacts(srcRelative(path), readFileSync(path, 'utf8'))),
  )

  test('语料：扫 packages/backend/src 全部源文件', () => {
    expect(files.length).toBeGreaterThanOrEqual(3000)
    expect(frozenListProblems(PLAIN_OPERATIONS)).toEqual([])
  })

  test('⑥ 名单只减不增：多一行、换掉一行、少一行却不改记录、同一 id 两行都报（RFC-734）', () => {
    const planted = [TASKS, 'POST', '/api/tasks/:id/planted', 'task-execution.planted.v1'] as const
    const problems = (rows: Parameters<typeof frozenListProblems>[0]): string[] =>
      frozenListProblems(rows).map((problem) => problem.replace(/ids [0-9a-f]{64}/, 'ids …'))
    const changed = (rows: number): string =>
      `the plain route operations bound by MCP tools changed (${rows} rows, 75 frozen, ids …): ` +
      'a row may only leave, and a new operation needs a descriptor from its owner'
    expect(problems([...PLAIN_OPERATIONS, planted])).toEqual([changed(76)])
    // One operation got its descriptor and another took the free place: as many rows as before.
    expect(problems([...PLAIN_OPERATIONS.slice(1), planted])).toEqual([changed(75)])
    // A row that leaves is right, and the record follows it.
    expect(problems(PLAIN_OPERATIONS.slice(1))).toEqual([changed(74)])
    expect(problems([...PLAIN_OPERATIONS.slice(1), PLAIN_OPERATIONS[1]!])).toEqual([
      changed(75),
      `${PLAIN_OPERATIONS[1]![3]}: listed twice`,
    ])
  })

  test('① 每个普通路由操作的 id 恰由一条 owner 路由元数据声明，引用与元数据逐字一致；没有别的路由带引用', () => {
    expect(facts.routeRefs).toHaveLength(PLAIN_OPERATIONS.length)
    expect(ownershipProblems(facts)).toEqual([])
  })

  test('② httpOperationRef 只在 8 个 owner 引用文件里调用，普通路由引用恰用一次（描述符引用 0 次），路由只从同目录取引用', () => {
    expect([...new Set(facts.definitions.map((definition) => definition.file))].sort()).toEqual([
      ...REF_FILES,
    ])
    expect(facts.definitions).toHaveLength(PLAIN_OPERATIONS.length + 30)
    expect(
      facts.definitions.filter((definition) => DESCRIPTOR_REF.test(definition.id ?? '')),
    ).toHaveLength(30)
    expect(refFileProblems(facts)).toEqual([])
    const owners = new Set(PLAIN_OPERATIONS.map(([file]) => file.split('/').slice(0, 2).join('/')))
    // RFC-678: resource-catalog's ref file keeps only the 30 descriptor refs (its one file with plain route operations,
    // the workgroup task room, moved to task-execution); every other ref file belongs to an owner of listed routes.
    const descriptorOnly = 'modules/resource-catalog/inbound/http/operationRefs.ts'
    expect(
      facts.definitions
        .filter((definition) => definition.file === descriptorOnly)
        .every((definition) => DESCRIPTOR_REF.test(definition.id ?? '')),
    ).toBe(true)
    expect(
      REF_FILES.filter((file) => file !== descriptorOnly).map((file) =>
        file.split('/').slice(0, 2).join('/'),
      ),
    ).toEqual([...owners].sort())
  })
})

// ---------------------------------------------------------------------------
// ③④ runtime: real mounts of the 14 route files with stub dependencies (handlers never run)

const stub: unknown = new Proxy(function stubbed() {}, {
  get: (_target, property) => (property === 'then' ? undefined : stub),
  apply: () => stub,
})

function mountListedRouteFiles(app: Hono): void {
  const any = stub as never
  mountTaskRoutes(app, any)
  mountReviewRoutes(app, any, '/nonexistent-rfc670-app-home')
  mountClarifyRoutes(app, any)
  mountTaskQuestionRoutes(app, any)
  mountTaskClarifyDirectiveRoutes(app, any)
  mountWorkgroupTaskRoutes(app, any)
  mountFusionRoutes(app, any)
  mountRepoRoutes(app, any)
  mountCachedRepoRoutes(app, any)
  mountRepoGroupRoutes(app, any)
  mountScheduledTaskRoutes(app, any)
  mountCapabilityTemplateRoutes(app, any)
  mountMemoryRoutes(app, any, any)
  mountGraphDesignRoutes(app, any, any)
}

/** RFC-672: every ref the assembled MCP surface names (tools' named refs and resource kinds' refs), by id. */
function surfaceRefs(): HttpOperationRef[] {
  const out = new Map<string, HttpOperationRef>()
  for (const tool of MCP_TOOL_SURFACE.tools)
    for (const ref of Object.values(tool.operations)) out.set(ref.id, ref)
  for (const kind of MCP_TOOL_SURFACE.kinds)
    for (const ref of Object.values(kind.operations)) if (ref !== undefined) out.set(ref.id, ref)
  return [...out.values()]
}

/** The frozen rows declared the way the deleted binding table did (the order-dependence negative control). */
function declareFrozenRows(): void {
  for (const [, method, path, id] of PLAIN_OPERATIONS)
    declareHttpOperation({ id, method: method as DeclaredHttpOperation['method'], path })
}

const EMPTY_CATALOG: OperationCatalogTestCheckpoint = Object.freeze({
  declarationsById: [],
  declarationsByRoute: [],
  routeDerivedDeclarationIds: [],
  descriptors: [],
  routesById: [],
  routesByKey: [],
  tools: [],
  resources: [],
})

function catalogFacts(): string {
  const checkpoint = captureOperationCatalogForTests()
  const sorted = <T>(entries: ReadonlyArray<readonly [string, T]>) =>
    [...entries].sort((left, right) => left[0].localeCompare(right[0]))
  return JSON.stringify({
    declarationsById: sorted(checkpoint.declarationsById),
    declarationsByRoute: sorted(checkpoint.declarationsByRoute),
    routeDerived: [...checkpoint.routeDerivedDeclarationIds].sort(),
    routesById: sorted(checkpoint.routesById),
    routesByKey: sorted(checkpoint.routesByKey),
  })
}

beforeEach(() => {
  useScopedRouteRegistry({ reset: true })
  restoreOperationCatalogForTests(EMPTY_CATALOG)
})

describe('RFC-670 ③ —— 路由自己声明名单里的 id（RFC-672 起不再有绑定表）', () => {
  test('挂路由即得名单里的每个声明：形态 route、kind 随方法；之后再按冻结行声明是空操作', () => {
    mountListedRouteFiles(new Hono())
    const routesOnly = captureOperationCatalogForTests()
    expect(routesOnly.declarationsById.length).toBeGreaterThanOrEqual(PLAIN_OPERATIONS.length)
    const routesFirst = catalogFacts()
    declareFrozenRows()
    expect(catalogFacts()).toBe(routesFirst)
    const declared = PLAIN_OPERATIONS.map(([, , , id]) => {
      const declaration = lookupDeclaredHttpOperationById(id as never)
      return [
        id,
        declaration?.method,
        declaration?.path,
        declaration?.kind,
        declaration?.implementation,
      ]
    })
    expect(declared).toEqual(
      PLAIN_OPERATIONS.map(([, method, path, id]) => [
        id,
        method,
        path,
        method === 'GET' ? 'query' : 'command',
        'route',
      ]),
    )
  })

  test('名单里的 id 是 owner 起的，不是从路由推导的 http.*；同一批文件的其余路由各得一个推导的 id', () => {
    mountListedRouteFiles(new Hono())
    const derived = new Set(captureOperationCatalogForTests().routeDerivedDeclarationIds)
    expect(derived.size).toBeGreaterThan(0)
    expect([...derived].filter((id) => !id.startsWith('http.'))).toEqual([])
    for (const [, , , id] of PLAIN_OPERATIONS) {
      expect(lookupDeclaredHttpOperationById(id as never)?.implementation).toBe('route')
      expect(derived.has(id as never)).toBe(false)
    }
  })

  test('构造引用不写目录', () => {
    const before = catalogFacts()
    const ref = httpOperationRef({
      id: 'rfc670-probe.read-probe.v1',
      method: 'GET',
      path: '/api/rfc670-probe',
    })
    expect(Object.isFrozen(ref)).toBe(true)
    expect(catalogFacts()).toBe(before)
    expect(lookupDeclaredHttpOperationById(ref.id)).toBeUndefined()
    expect(() =>
      httpOperationRef({ id: 'Not An Id', method: 'GET', path: '/api/rfc670-probe' }),
    ).toThrow(OperationCatalogError)
  })
})

// ---------------------------------------------------------------------------
// ④ negative controls

const handler = () => new Response('ok')

function meta(overrides: Partial<RouteMeta>): RouteMeta {
  return {
    method: 'GET',
    path: '/api/rfc670-probe/:id',
    permissions: ['tasks:read'],
    tokenAccess: 'allow',
    summary: 'RFC-670 probe route',
    ...overrides,
  }
}

describe('RFC-670 ④ —— 负对照', () => {
  test('引用与元数据的方法 / 路径不符即抛 RouteMetaError，目录不写', () => {
    const routes = useScopedRouteRegistry()
    const ref = httpOperationRef({
      id: 'rfc670-probe.read-probe.v1',
      method: 'GET',
      path: '/api/rfc670-probe/:id',
    })
    expect(() =>
      routes.registerRoute(new Hono(), meta({ method: 'POST', operation: ref }), handler),
    ).toThrow(RouteMetaError)
    expect(() =>
      routes.registerRoute(
        new Hono(),
        meta({ path: '/api/rfc670-probe/:other', operation: ref as never }),
        handler,
      ),
    ).toThrow(RouteMetaError)
    expect(lookupDeclaredHttpOperationById(ref.id)).toBeUndefined()
    routes.registerRoute(new Hono(), meta({ operation: ref }), handler)
    expect(lookupDeclaredHttpOperationById(ref.id)).toEqual({
      id: ref.id,
      kind: 'query',
      method: 'GET',
      path: '/api/rfc670-probe/:id',
      implementation: 'route',
    })
  })

  test('路由已绑别的 id、id 已绑别的路由，都抛 OperationCatalogError', () => {
    const routes = useScopedRouteRegistry()
    declareHttpOperation({
      id: 'rfc670-probe.read-other.v1',
      method: 'GET',
      path: '/api/rfc670-probe/:id',
    })
    const ref = httpOperationRef({
      id: 'rfc670-probe.read-probe.v1',
      method: 'GET',
      path: '/api/rfc670-probe/:id',
    })
    expect(() => routes.registerRoute(new Hono(), meta({ operation: ref }), handler)).toThrow(
      OperationCatalogError,
    )
    declareHttpOperation({
      id: 'rfc670-probe.read-elsewhere.v1',
      method: 'GET',
      path: '/api/rfc670-elsewhere',
    })
    const moved = httpOperationRef({
      id: 'rfc670-probe.read-elsewhere.v1',
      method: 'GET',
      path: '/api/rfc670-probe/:x',
    })
    expect(() =>
      routes.registerRoute(
        new Hono(),
        meta({ path: '/api/rfc670-probe/:x', operation: moved }),
        handler,
      ),
    ).toThrow(OperationCatalogError)
  })

  test('同一路由带 / 不带引用的两份声明不是同一合同', () => {
    const routes = useScopedRouteRegistry()
    const ref = httpOperationRef({
      id: 'rfc670-probe.read-probe.v1',
      method: 'GET',
      path: '/api/rfc670-probe/:id',
    })
    routes.registerRoute(new Hono(), meta({ operation: ref }), handler)
    routes.registerRoute(new Hono(), meta({ operation: { ...ref } }), handler)
    expect(() => routes.registerRoute(new Hono(), meta({}), handler)).toThrow(RouteMetaError)
  })

  test('路由缺引用时先挂路由，随后按冻结行声明即抛（RFC-670 之前的顺序依赖，本守卫认得出它回来）', () => {
    // A listed route registered without its ref, as before RFC-670: the catalog derives an http.* id from the route.
    useScopedRouteRegistry().registerRoute(
      new Hono(),
      meta({ method: 'GET', path: '/api/tasks/:id', summary: 'RFC-670 probe without ref' }),
      handler,
    )
    expect(() => declareFrozenRows()).toThrow(/already bound to operation http\./)
  })

  test('①② 的判据认得出伪造的缺引用、多余引用、平台内引用与跨目录引用', () => {
    const fabricated = merge([
      sourceFacts(
        'modules/task-execution/inbound/http/operationRefs.ts',
        [
          "import { httpOperationRef } from '@/platform/operations/catalog'",
          'export const TASK_OPERATION_REFS = Object.freeze({',
          "  taskGet: httpOperationRef({ id: 'task-execution.get-task.v1', method: 'GET', path: '/api/tasks/:id/x' }),",
          "  unused: httpOperationRef({ id: 'task-execution.unused.v1', method: 'GET', path: '/api/unused' }),",
          '})',
        ].join('\n'),
      ),
      sourceFacts(
        'modules/task-execution/inbound/http/taskRoutes.ts',
        [
          "import { TASK_OPERATION_REFS } from './operationRefs'",
          "registerRoute(app, { method: 'GET', path: '/api/tasks/:id', operation: TASK_OPERATION_REFS.taskGet }, h)",
          "registerRoute(app, { method: 'GET', path: '/api/other', operation: TASK_OPERATION_REFS.missing }, h)",
        ].join('\n'),
      ),
      sourceFacts(
        'platform/http/probe.ts',
        "const ref = httpOperationRef({ id: 'platform.probe.v1', method: 'GET', path: '/api/p' })",
      ),
      sourceFacts(
        'modules/memory/inbound/http/memoryRoutes.ts',
        "import { MEMORY_OPERATION_REFS } from '@/modules/memory/public/operationRefs'",
      ),
    ])
    const ownership = ownershipProblems(fabricated)
    expect(ownership).toContain(
      'task-execution.get-task.v1: TASK_OPERATION_REFS.taskGet names GET /api/tasks/:id/x task-execution.get-task.v1',
    )
    expect(ownership).toContain(
      'task-execution.list-tasks.v1: 0 route metas in modules/task-execution/inbound/http/taskRoutes.ts carry its ref',
    )
    expect(ownership).toContain(
      'unexpected ref on modules/task-execution/inbound/http/taskRoutes.ts GET /api/other: TASK_OPERATION_REFS.missing',
    )
    const files = refFileProblems(fabricated)
    expect(files).toContain(
      'httpOperationRef called outside an owner ref file: platform/http/probe.ts',
    )
    expect(files).toContain(
      'modules/task-execution/inbound/http/operationRefs.ts TASK_OPERATION_REFS.unused: used by 0 routes',
    )
    expect(files).toContain(
      'modules/memory/inbound/http/memoryRoutes.ts takes MEMORY_OPERATION_REFS from @/modules/memory/public/operationRefs, not its own ./operationRefs',
    )
  })
})

// ---------------------------------------------------------------------------
// ⑤ the binding table agrees with the frozen list; tools bind only listed or descriptor ids

describe('RFC-670 ⑤ —— MCP 面的普通路由引用与冻结名单逐字相同（RFC-672 起取自汇总后的面）', () => {
  test('工具与 kind 的普通路由引用 = 冻结的行（id / 方法 / 路径）', () => {
    const plain = surfaceRefs()
      .filter((ref) => !DESCRIPTOR_REF.test(ref.id))
      .map((ref) => [ref.id, ref.method, ref.path])
      .sort((left, right) => left[0]!.localeCompare(right[0]!))
    expect(plain).toEqual(
      PLAIN_OPERATIONS.map(([, method, path, id]) => [id, method, path]).sort((left, right) =>
        left[0]!.localeCompare(right[0]!),
      ),
    )
  })

  test('工具依赖的每个 HTTP id 要么在名单里，要么是 30 个描述符 id 之一', () => {
    const listed = new Set(PLAIN_OPERATIONS.map((row) => row[3]))
    const descriptors = new Set(
      surfaceRefs()
        .filter((ref) => DESCRIPTOR_REF.test(ref.id))
        .map((ref) => ref.id as string),
    )
    const stray = MCP_TOOL_SURFACE.tools
      .map((tool) => tool.binding)
      .filter((binding) => binding.kind !== 'mcp-local')
      .flatMap((binding) => operationDependencies(binding))
      .filter((id) => !listed.has(id) && !descriptors.has(id))
    expect(stray).toEqual([])
    expect(descriptors.size).toBe(30)
  })
})
