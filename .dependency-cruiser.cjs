// RFC-054 W1-7 — dependency-cruiser configuration.
//
// LOCKS: cross-package import direction + runtime import cycles. Any PR that
// crosses the wrong seam or closes a new require-time cycle fails
// `bun run depcheck`.
//
// Run:  bun run depcheck            (the ONLY supported entry point)
//
// ─────────────────────────────────────────────────────────────────────────
// 为什么这个文件不再自己写 `tsConfig`（2026-08-03 架构审视 A1 / WP-0）
//
// 原配置写死 `tsConfig: { fileName: 'tsconfig.base.json' }`，而 base 里
// **没有** `paths` —— `@/*` 只定义在各 package 自己的 tsconfig。于是每一条
// `@/...` 写法的 import 都 couldNotResolve 被静默丢出依赖图：实测后端
// **3365 / 5384 = 62.5%** 的依赖边门禁根本看不见，`bun run depcheck` 长期
// 报 0 违规。把 tsconfig 换对后立刻暴露 19 条真实违规（18 个 runtime 环 +
// 1 条 services→routes）。更糟的是绕环最常用的 `await import('@/…')` 恰好
// 100% 落在这个盲区里——「工具 + 约定双保险」实际退化成了纯人肉约定。
//
// 两个 package 的 `@/*` 指向不同目录（各自的 `src/`），一份 tsconfig 无法
// 同时服务两者；`options.enhancedResolveOptions.alias` 又不被 schema 接受
// （报 `must NOT have additional properties`）。所以正解是**每个 package
// 各跑一次**，由 `scripts/depcheck.ts` 生成扁平化（无 `extends`，绝对
// `baseUrl`）的 per-package tsconfig 并经 DEPCRUISE_TSCONFIG 传进来。
//
// 这里刻意 **fail-closed**：拿不到该环境变量就抛错，而不是退回「解析不了
// 就当没有这条边」的静默失明——后者正是上面那个两年没人发现的形态。
// ─────────────────────────────────────────────────────────────────────────

const tsConfigFileName = process.env.DEPCRUISE_TSCONFIG
if (!tsConfigFileName) {
  throw new Error(
    'DEPCRUISE_TSCONFIG is not set. Run `bun run depcheck` — invoking depcruise\n' +
      'directly would resolve no `@/*` alias and silently drop ~62% of the\n' +
      'dependency graph, which is exactly the failure this gate now prevents.',
  )
}

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-production-to-system-mocks',
      severity: 'error',
      comment:
        'The unified system mock package is test-only. Production backend, ' +
        'frontend, and shared source graphs must never import it, including ' +
        'through a relative path that bypasses the workspace package name.',
      from: { path: '^packages/(backend|frontend|shared)/src/' },
      to: { path: '^packages/system-mocks/' },
    },
    {
      name: 'no-frontend-to-backend',
      severity: 'error',
      comment:
        'Frontend code must not import from the backend package directly. ' +
        'Share types / runtime helpers via @agent-workflow/shared instead.',
      from: { path: '^packages/frontend/src/' },
      to: { path: '^packages/backend/' },
    },
    {
      name: 'no-shared-to-app',
      severity: 'error',
      comment:
        '`packages/shared` is the bottom of the dep graph. It must not ' +
        'import from `packages/backend` or `packages/frontend` (which ' +
        'depend ON it).',
      from: { path: '^packages/shared/src/' },
      to: { path: '^packages/(backend|frontend)/' },
    },
    {
      // RFC-284 T2（2026-08-12 审计 N10 / A8-1）— routes 层禁止直查 db。
      // 「业务写路径必须过 service」此前在这条缝上是纯人肉约定，webhook 域
      // 整个 CRUD 已经用脚投票漂进了路由层。存量违例逐条记在
      // scripts/depcheck.ts → KNOWN_VIOLATIONS（棘轮只减不增）；type-only
      // 边放行——类型引用在 emit 后消失，不构成绕过 service 的数据通路。
      // RFC-349 已把 route→DB 存量清零；规则继续以零基线阻止回归。
      // RFC-661（RFC-294 S19）：routes/ 已于 RFC-641 清空，路由改为各模块的 inbound/——起点改认 inbound；
      // 终点除 SQLite 客户端目录外加上持久化面（与 tests/architecture/rfc294Gates.ts 的 PERSISTENCE_SURFACE 同一组文件）。
      // RFC-733：src/db/ 迁入 platform/persistence/sqlite/（rfc294Gates.ts 的 SQLITE_CLIENT_ROOT），终点随之改认该目录。
      name: 'no-routes-to-db',
      severity: 'error',
      comment:
        'Inbound adapters (modules/*/inbound/, which replaced routes/) are HTTP transport adapters; persistence goes ' +
        'through the module application. An inbound file importing the SQLite client (@/platform/persistence/sqlite/*) ' +
        'or the persistence surface (session tables, table definitions) bypasses it (ACL, OCC, audit). Existing debt ' +
        'is ledgered in scripts/depcheck.ts.',
      from: { path: '^packages/backend/src/modules/[a-z0-9-]+/inbound/' },
      to: {
        path: '^packages/backend/src/(platform/persistence/sqlite/|(platform/persistence/(sessionTables|schema/(tables|drizzle|nativeTables))|bootstrap/persistenceSchema|(modules|platform)/[a-z0-9-]+/(infrastructure/persistence/[A-Za-z]*[Ss]chema|composition/schema))[.]ts$)',
        dependencyTypesNot: ['type-only'],
      },
    },
    {
      // RFC-317 T41（findings TP-03）— ws/ 与 mcp/ 同样是传输层，禁止直查 db。
      //
      // 为什么补这一条：`no-routes-to-db` 的 from 只写了 `routes/`，于是 ws/ 与 mcp/
      // **不被任何规则覆盖**（.dependency-cruiser.cjs 的 forbidden 全表都不匹配它们）。
      // 实测代价：`ws/registry.ts` 直接 import 了 6 张业务表跑 Drizzle select，
      // 还手写过一条 `SELECT status, access_revision FROM users`（另一个 context 的私表）
      // ——RFC-294 的 preflight AST 扫描器看不见它，因为 ws/ 在 MODULES_ROOT 之外，
      // 而一条 SQL 字符串根本不是 import 边。裸 SQL 已在 T41 改走 identity-access 的
      // public 端口；剩下的 6 张表边逐条入账，棘轮只减不增。
      // RFC-349 已把 WS/MCP→DB 存量清零；规则继续以零基线阻止回归。
      // RFC-661（RFC-294 S19）：起点加 platform/http 与 HTTP 应用（RFC-734 前是 server.ts，现在是 bootstrap/ 的
      // httpApplication.ts 与 httpRoutes.ts）；终点加持久化面。类型边由架构报告的 transport-to-db
      // 计数（architecture/counts.json max=0）看住。
      name: 'no-transport-to-db',
      severity: 'error',
      comment:
        'The WebSocket transport (platform/websocket/ since RFC-650), the MCP transport (platform/mcp/ since RFC-644), ' +
        'the HTTP platform (platform/http/) and the HTTP application (bootstrap/httpApplication.ts, ' +
        'bootstrap/httpRoutes.ts) are transports, exactly like the inbound adapters. Reaching ' +
        'into the SQLite client or the persistence surface from a transport bypasses the module layer (ACL, OCC, ' +
        'audit) and is invisible to every import-based architecture guard once it degrades ' +
        'into a raw SQL string. Existing debt is ledgered in scripts/depcheck.ts.',
      from: {
        path: '^packages/backend/src/(platform/(mcp|websocket|http)/|bootstrap/http(Application|Routes)[.]ts$)',
      },
      to: {
        path: '^packages/backend/src/(platform/persistence/sqlite/|(platform/persistence/(sessionTables|schema/(tables|drizzle|nativeTables))|bootstrap/persistenceSchema|(modules|platform)/[a-z0-9-]+/(infrastructure/persistence/[A-Za-z]*[Ss]chema|composition/schema))[.]ts$)',
        dependencyTypesNot: ['type-only'],
      },
    },
    {
      // RFC-743: where frontend code goes and which way it is taken (design §1.2). A reversed edge that is only a type passes
      // the first four rules; the last two ask whether the folder may exist at all, so they count types too. Every folder is
      // written out in full: `every folder a rule names exists` (depcheck-gate.test.ts) turns red on a name left behind.
      name: 'frontend-routes-are-the-top',
      severity: 'error',
      comment:
        'Nothing takes a route file but router.tsx and other routes. Move what is shared to the feature or to components/.',
      from: {
        path: '^packages/frontend/src/',
        pathNot: '^packages/frontend/src/(routes/|router[.]tsx$)',
      },
      to: { path: '^packages/frontend/src/routes/', dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'frontend-base-takes-no-ui',
      severity: 'error',
      comment:
        'lib, api, stores, i18n, data and types stand below the screens and the hooks. Move the shared part down, or the file up.',
      from: { path: '^packages/frontend/src/(lib|api|stores|i18n|data|types)/' },
      to: {
        path: '^packages/frontend/src/(components|features|routes|hooks)/',
        dependencyTypesNot: ['type-only'],
      },
    },
    {
      name: 'frontend-hooks-take-no-ui',
      severity: 'error',
      comment:
        'A shared hook takes no component, feature or route. A hook of one feature lives in that feature.',
      from: { path: '^packages/frontend/src/hooks/' },
      to: {
        path: '^packages/frontend/src/(components|features|routes)/',
        dependencyTypesNot: ['type-only'],
      },
    },
    {
      name: 'frontend-shared-piece-takes-no-feature',
      severity: 'error',
      comment:
        'A shared component takes nothing of one feature. Put a component only one feature uses into features/<feature>/.',
      from: {
        path: '^packages/frontend/src/components/([^/]+$|(gallery|icons|operations|prose|shell|split|tour)/)',
        pathNot:
          '^packages/frontend/src/components/(AgentForm|AgentImportDialog|InputsEditor|NodeDetailDrawer|Onboarding|OutputsEditor|RuntimeList|RuntimeParameterPicker)[.]tsx$',
      },
      to: {
        path: '^packages/frontend/src/(features/|components/([^/]+/|(AgentForm|AgentImportDialog|InputsEditor|NodeDetailDrawer|Onboarding|OutputsEditor|RuntimeList|RuntimeParameterPicker)[.]tsx$))',
        pathNot:
          '^packages/frontend/src/components/(gallery|icons|operations|prose|shell|split|tour)/',
        dependencyTypesNot: ['type-only'],
      },
    },
    {
      name: 'frontend-new-feature-goes-under-features',
      severity: 'error',
      comment:
        'components/ gets no new folder: a new feature goes to features/<what the user sees>/. The list only shrinks (RFC-743).',
      from: { path: '^packages/frontend/src/' },
      to: {
        path: '^packages/frontend/src/components/[^/]+/',
        pathNot:
          '^packages/frontend/src/components/(account|agent|agent-ports|agents|auth|canvas|changes|clarify|code|digital-employees|events|execution-contracts|fusion|gallery|home|icons|intent|inventory|launch|mcps|memory|node-session|observability|operations|prose|repos|review|runtime-parameters|settings|shell|skill|skills|split|structure|task-creation|tasks|tour|users|webhooks|workflow-editor|workgroup)/',
      },
    },
    {
      name: 'frontend-no-new-top-folder',
      severity: 'error',
      comment:
        'src/ gets no new folder: a new feature goes to features/<what the user sees>/ (RFC-743).',
      from: { path: '^packages/frontend/src/' },
      to: {
        path: '^packages/frontend/src/[^/]+/',
        pathNot:
          '^packages/frontend/src/(api|components|data|features|hooks|i18n|lib|routes|stores|types)/',
      },
    },
    {
      // RFC-217 T1 (G1) — ban RUNTIME import cycles. The workgroup constants
      // cycle (`launch → task → scheduler → runner → rounds → launch`,
      // workgroupRounds pre-move header) was cut by extracting
      // services/workgroup/constants.ts; this rule keeps every future cycle
      // out. `viaOnly.dependencyTypesNot` skips cycles that only close over
      // `import type` edges — those vanish at emit and cannot produce the
      // RFC-079 "undefined top-level const under unlucky init order" class.
      //
      // RFC-377 removed the remaining git, output-kind and conversation cycles.
      // KNOWN_VIOLATIONS has no no-circular entries. Future exceptions require
      // an exact (rule, from, to) entry with why / removeWhen / removeWave,
      // a matching ledger marker here, and an explicit growth justification.
      name: 'no-circular',
      severity: 'error',
      comment:
        'No import cycle at run time: a value read while the cycle loads may still be undefined. Move what both files need into ' +
        'a third one, or take it with `import type` if it is only a type.',
      from: {},
      to: { circular: true, viaOnly: { dependencyTypesNot: ['type-only'] } },
    },
  ],
  options: {
    // Tree-shake the dep graph so we don't analyze test scaffolding or
    // node_modules.
    doNotFollow: {
      path: ['node_modules', '\\.opencode'],
    },
    exclude: {
      path: [
        'node_modules',
        'dist',
        '\\.opencode',
        'packages/.*/tests/',
        'packages/.*/dist/',
        '\\.test\\.tsx?$',
      ],
    },
    tsPreCompilationDeps: true,
    // Per-package, generated by scripts/depcheck.ts (see header). NEVER point
    // this at tsconfig.base.json — that file has no `paths`, and the gate goes
    // blind to ~62% of the graph without failing.
    tsConfig: {
      fileName: tsConfigFileName,
    },
    enhancedResolveOptions: {
      conditionNames: ['import', 'require', 'node', 'default'],
      // RFC-743: the endpoint contracts are imported by sub-path (`@agent-workflow/shared/api/*`), which only `exports` resolves.
      exportsFields: ['exports'],
      extensions: ['.ts', '.tsx', '.js', '.jsx', '.json'],
    },
    progress: { type: 'none' },
  },
}
