// RFC-319 —— 工作流列表、搜索、三态与引用拒删 e2e（WF-03 / WF-04 / WF-05 / WF-50）。
// Companion ACL / copy / launch / builtin cases run in parallel in
// `e2e/rfc319-workflow-acl-matrix.spec.ts` (RFC-696 T3c).
import { expect, test } from '@playwright/test'
import { existsSync, rmSync, writeFileSync } from 'node:fs'

import { createRfc319WorkflowListHarness, type RefusalBody } from './helpers/rfc319WorkflowList'

test.setTimeout(120_000)

const ctx = createRfc319WorkflowListHarness({ slowHold: true })
const {
  raw,
  json,
  nextTag,
  seedUser,
  definitionWithInputs,
  seedWorkflow,
  getWorkflow,
  listWorkflows,
  saveWorkflow,
  deleteWorkflowRequest,
  makePublicForThisTest,
  openAs,
  metaChips,
  badgeChips,
  cardOrder,
  openWorkflowActions,
} = ctx

test.beforeAll(() => ctx.setup())
test.afterEach(() => ctx.cleanupPublicised())
test.afterAll(() => ctx.teardown())

// ---------------------------------------------------------------------------
// WF-03
// ---------------------------------------------------------------------------

test('WF-03 工作流列表卡片：节点数 / 版本 / 私有徽章 / 归属人逐格正确，保存一次后节点数与版本跟着变且该卡排到最前', async ({
  browser,
}) => {
  const tag = nextTag('wf03')
  const owner = await seedUser(tag)
  const prefix = `rfc319w-${tag}`

  const alpha = await seedWorkflow(owner, `${prefix}-alpha`, 'Reads the release diff', 2)
  // 描述留空：卡片必须落到 `(no description)` 斜体兜底，而不是渲染一个空行——
  // 空行会让用户以为描述加载失败。
  const bravo = await seedWorkflow(owner, `${prefix}-bravo`, '', 1)
  const charlie = await seedWorkflow(owner, `${prefix}-charlie`, 'Merges shard results', 3)
  // charlie 转公开：Private 徽章必须是**有条件**渲染的，否则它等于一个常量装饰。
  await makePublicForThisTest(owner, charlie.id)

  // 服务端真值：这个账号看得见的**恰好**是它自己种的三条。这一格同时锁住两件事:
  // framework built-in（aw-skill-fusion）被 excludeBuiltinWorkflows 剥掉了,
  // 别的账号的私有工作流也照 ACL 过滤掉了。任何一边漏了，下面所有计数都会错。
  expect(
    (await listWorkflows(owner.token)).map((w) => w.name).sort(),
    '这个新账号看到的工作流不等于它自己建的三条 ⇒ 要么 framework 内建行漏进了用户列表，' +
      '要么别人的私有工作流对他可见',
  ).toEqual([alpha.name, bravo.name, charlie.name].sort())

  const side = await openAs(browser, owner.token)
  try {
    const { page } = side
    await page.goto(`${ctx.daemon.baseUrl}/workflows`)

    await expect(
      page.getByTestId('gallery-count'),
      '页面上的条数与服务端可见集合对不上 ⇒ 用户看到的是一份残缺（或多出别人）的清单',
    ).toHaveText('3 items', { timeout: 60_000 })

    // (1) 事实 chip 逐格。断的是**整个数组**而不是 contains：多一格和少一格
    //     同样是事故（一个凭空的数字用户会当真，一个消失的数字用户会去别处猜）。
    await expect
      .poll(() => metaChips(page, alpha.name), { timeout: 30_000 })
      .toEqual([
        // 节点数是「这个流程有多大」的唯一速览，且 RFC-311 C2 之后它由**服务端**
        // 计算——前端无从自证，错了也不会有任何别的症状。
        '2 nodes',
        // 版本号错 ⇒ 两个标签页显示同一版，用户以为在改最新的，实际在改旧的。
        'v1',
      ])
    await expect
      .poll(() => metaChips(page, bravo.name), { timeout: 30_000 })
      .toEqual([
        // 单数形态单独锁一格：i18n 复数键漏了会渲染成 "1 nodes"，那是产品在说
        // 一句不通的话。
        '1 node',
        'v1',
      ])
    expect(await metaChips(page, charlie.name)).toEqual(['3 nodes', 'v1'])

    // (2) 归属 chip 逐格。
    // Owner names arrive in a separate lookup after the collection request.
    // Keep the complete chip assertions, and wait for that actual UI result.
    await expect
      .poll(() => badgeChips(page, alpha.name), {
        timeout: 30_000,
        message:
          '私有徽章或归属人掉了 ⇒ 用户以为随手建的工作流对全平台可见（或反过来），' +
          '多人实例里同名工作流也分不清是谁的',
      })
      .toEqual(['Private', owner.username])
    await expect
      .poll(() => badgeChips(page, charlie.name), {
        timeout: 30_000,
        message:
          '公开工作流也挂着 Private 徽章 ⇒ 这个徽章是常量装饰，用户再也无法一眼分辨' +
          '哪些工作流是共享出去的',
      })
      .toEqual([owner.username])

    // (3) 描述与它的兜底。
    await expect(
      page.getByTestId(`workflow-card-${alpha.name}`).locator('.gallery-card__desc'),
      '卡片不显示描述 ⇒ 名字相近的一批工作流只能靠点进去逐个辨认',
    ).toHaveText('Reads the release diff')
    await expect(
      page.getByTestId(`workflow-card-${bravo.name}`).locator('.gallery-card__desc'),
      '没有描述时渲染成空行 ⇒ 用户以为描述加载失败，而不是「本来就没写」',
    ).toHaveText('(no description)')

    // (4) updatedAt 倒序：先证明当前渲染顺序**就是**服务端 updatedAt 的降序，
    //     再用一次真实保存把最旧的那条顶到最前——「刚改完的排最前」是用户回到列表
    //     时唯一依赖的定位方式。
    const expectedOrder = (await listWorkflows(owner.token))
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((w) => w.name)
    expect(
      await cardOrder(page),
      '卡片顺序与服务端 updatedAt 降序不一致 ⇒ 列表的排序承诺是假的',
    ).toEqual(expectedOrder)

    // 把 alpha（最先建、因而最旧的一条）改一次：节点数 2 → 4、版本 1 → 2。
    const saved = await saveWorkflow(owner, alpha, {
      description: 'Reads the release diff (revised)',
      definition: definitionWithInputs(4),
    })
    expect(saved.status, `保存 alpha 失败：${saved.body}`).toBe(200)

    await page.reload()
    await expect(page.getByTestId('gallery-count')).toHaveText('3 items', { timeout: 60_000 })
    await expect
      .poll(() => metaChips(page, alpha.name), { timeout: 30_000 })
      .toEqual([
        // 服务端重算的节点数没跟上 ⇒ 用户改完流程回到列表，看到的仍是改动前的规模。
        '4 nodes',
        // 版本号没前进 ⇒ 用户无法判断自己手里这一版是不是最新的。
        'v2',
      ])
    expect(
      (await cardOrder(page))[0],
      '刚保存过的工作流没有排到最前 ⇒ 用户回到列表要在几十张卡片里重新找自己刚才在弄的那个',
    ).toBe(alpha.name)
  } finally {
    await side.context.close()
  }
})

// ---------------------------------------------------------------------------
// WF-04
// ---------------------------------------------------------------------------

test('WF-04 工作流列表搜索：按名称 / 描述 / 卡片可见事实过滤，无匹配给空态与「清空搜索」', async ({
  browser,
}) => {
  const tag = nextTag('wf04')
  const owner = await seedUser(tag)
  // 工作流名**不含**用户名：下面要用 owner 的显示名去搜，若名字里带着它，
  // 搜到就分不清是命中了标题还是命中了 searchText 里的归属人。
  const prefix = `rfc319w-${tag}`

  const alpha = await seedWorkflow(owner, `${prefix}-alpha`, 'Nightly regression sweep', 2)
  const bravo = await seedWorkflow(owner, `${prefix}-bravo`, 'Release note drafting', 1)
  const charlie = await seedWorkflow(owner, `${prefix}-charlie`, 'Shard result merging', 3)
  // 让 Private 成为一个**有区分力**的搜索词：三条里只有两条是私有的。
  await makePublicForThisTest(owner, charlie.id)

  const side = await openAs(browser, owner.token)
  try {
    const { page } = side
    await page.goto(`${ctx.daemon.baseUrl}/workflows`)

    const count = page.getByTestId('gallery-count')
    const search = page.getByTestId('gallery-search')
    await expect(count).toHaveText('3 items', { timeout: 60_000 })

    // (1) 按标题片段（最基本的那条路径）。
    await search.fill('-bravo')
    await expect(count, '按名字片段搜不到 ⇒ 搜索这条最基本的路径断了').toHaveText('1 item')
    await expect(
      page.getByTestId(`workflow-card-${alpha.name}`),
      '被过滤掉的卡片仍留在 DOM 里 ⇒ 搜索只是视觉遮挡，键盘 / 读屏用户照样会走到它',
    ).toHaveCount(0)
    await expect(page.getByTestId(`workflow-card-${bravo.name}`)).toHaveCount(1)

    // (2) 按描述里的词——名字里一个字都没有。
    await search.fill('regression')
    await expect(
      count,
      '按描述搜不到 ⇒ 用户凭「那个跑夜间回归的流程」去找，只能一张张翻卡片',
    ).toHaveText('1 item')
    await expect(page.getByTestId(`workflow-card-${alpha.name}`)).toHaveCount(1)

    // (3) 按**卡片上可见、标题与描述里都没有的事实**过滤——这是过滤器与「只搜标题」
    //     的分水岭。三条：节点数、私有徽章、归属人。
    await search.fill('3 nodes')
    await expect(
      count,
      '按节点数搜不到 ⇒ 过滤退化成只搜标题，卡片上写着的事实用户却搜不出来',
    ).toHaveText('1 item')
    await expect(page.getByTestId(`workflow-card-${charlie.name}`)).toHaveCount(1)

    await search.fill('Private')
    await expect(
      count,
      '按 Private 搜到的条数不等于私有工作流的条数 ⇒ 「哪些还没共享出去」这个问题在界面上无解',
    ).toHaveText('2 items')
    await expect(
      page.getByTestId(`workflow-card-${charlie.name}`),
      '公开的工作流也被 Private 搜了出来 ⇒ 可见性在过滤面上被混为一谈',
    ).toHaveCount(0)

    await search.fill(owner.username)
    await expect(
      count,
      '按归属人搜不到他名下的工作流 ⇒ 多人实例里「这几个是谁的」只能靠一格一格看',
    ).toHaveText('3 items')

    // (4) 无匹配：必须给空态 + 一键清空，而不是一片空白。
    await search.fill('zzz-no-such-workflow')
    const noMatches = page.getByTestId('gallery-no-matches')
    await expect(
      noMatches,
      '搜不到东西时页面一片空白 ⇒ 用户分不清是「没有匹配」还是「加载失败」',
    ).toBeVisible()
    await expect(noMatches).toContainText('No matches')
    await expect(
      page.getByTestId('workflows-empty'),
      '无匹配时却渲染成「你还没有工作流」⇒ 用户会去重建一个已经存在的工作流',
    ).toHaveCount(0)
    await expect(
      page.getByTestId('gallery-grid'),
      '无匹配空态与残留网格同时出现 ⇒ 界面自相矛盾',
    ).toHaveCount(0)
    await expect(count, '无匹配时条数没归零 ⇒ 那个数字与眼前的页面对不上').toHaveText('0 items')

    // (5) 清空搜索：列表复原 + 焦点回到搜索框（否则用户想重新输入还得再点一次）。
    const clear = noMatches.getByRole('button', { name: 'Clear search', exact: true })
    await expect(clear, '无匹配空态里没有「清空搜索」⇒ 用户只能手动全选删除输入框').toHaveCount(1)
    await clear.click()
    await expect(count, '清空搜索后列表没复原 ⇒ 一次搜索就把列表弄丢了').toHaveText('3 items')
    await expect(search, '清空后输入框里还留着旧关键词 ⇒ 「清空」名不副实').toHaveValue('')
    await expect(search, '清空后焦点没还给搜索框 ⇒ 用户想重新输入还得再点一次').toBeFocused()
    for (const row of [alpha, bravo, charlie]) {
      await expect(
        page.getByTestId(`workflow-card-${row.name}`),
        `清空搜索后 ${row.name} 没回来 ⇒ 过滤是有副作用的，列表被永久裁剪了`,
      ).toHaveCount(1)
    }
  } finally {
    await side.context.close()
  }
})

// ---------------------------------------------------------------------------
// WF-05
// ---------------------------------------------------------------------------

test('WF-05 工作流列表的加载 / 读不到 / 真空三态：各自长得不一样，且重试真的把列表拉回来', async ({
  browser,
}) => {
  const tag = nextTag('wf05')

  // ---- (A) 加载态与故障态：一个已经有工作流的账号 ------------------------
  const owner = await seedUser(tag)
  const only = await seedWorkflow(owner, `rfc319w-${tag}-only`, 'the only one', 1)

  const side = await openAs(browser, owner.token)
  try {
    const { page } = side

    // 只拦**集合**那一条；详情 / ACL / 用户名批查都必须原样放行，否则红掉时
    // 分不清是列表三态坏了还是别的请求被误伤。
    let mode: 'hold' | 'fail' | 'pass' = 'hold'
    let releaseHold: (() => void) | null = null
    const held = new Promise<void>((resolveHold) => {
      releaseHold = resolveHold
    })
    await page.route(
      (url) => url.pathname === '/api/workflows',
      async (route) => {
        if (mode === 'hold') await held
        if (mode === 'fail') {
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ code: 'internal-error', message: 'injected list failure' }),
          })
          return
        }
        await route.continue()
      },
    )

    await page.goto(`${ctx.daemon.baseUrl}/workflows`)
    await expect(
      page.getByTestId('workflows-loading'),
      '列表还在飞的时候页面既没有加载态也没有内容 ⇒ 用户面对空白，会以为「我没有工作流」' +
        '而去重建一个',
    ).toBeVisible({ timeout: 60_000 })
    await expect(
      page.getByTestId('workflows-empty'),
      '还在加载就先把真空态画出来了 ⇒ 慢网络下每次打开列表都会先看到一句「你还没有工作流」',
    ).toHaveCount(0)

    mode = 'pass'
    expect(releaseHold, 'route 处理器没有装上 ⇒ 上面的加载态断言是空洞绿').not.toBeNull()
    ;(releaseHold as unknown as () => void)()
    await expect(page.getByTestId('gallery-count')).toHaveText('1 item', { timeout: 60_000 })
    await expect(page.getByTestId(`workflow-card-${only.name}`)).toHaveCount(1)

    // ---- 故障态 -----------------------------------------------------------
    mode = 'fail'
    await page.reload()
    const banner = page.getByRole('alert').first()
    await expect(
      banner,
      '列表读失败却没有任何提示 ⇒ 用户面对空列表，会认定「我没有工作流」',
    ).toBeVisible({ timeout: 60_000 })
    await expect(banner, '故障横幅不说是什么故障 ⇒ 用户既不知道该重试还是该找管理员').toContainText(
      'Internal server error.',
    )
    await expect(
      page.getByTestId('workflows-empty'),
      '读不到被画成了真空态 ⇒ 用户会去重建一个已经存在的工作流，然后撞重名；' +
        '这是本行最贵的一种红',
    ).toHaveCount(0)
    await expect(
      page.getByTestId('gallery-count'),
      '读不到却还报了个条数 ⇒ 那个数字是凭空的，用户会当真',
    ).toHaveCount(0)
    await expect(
      page.getByTestId(`workflow-card-${only.name}`),
      '故障态下还渲染出卡片 ⇒ 显示的是过期缓存却没有任何标记',
    ).toHaveCount(0)

    // 重试必须**真的重发请求**并把列表拉回来——只摆一个按钮等于没有恢复路径。
    mode = 'pass'
    await banner.getByRole('button', { name: 'Retry', exact: true }).click()
    await expect(
      page.getByTestId('gallery-count'),
      '点了重试列表没回来 ⇒ 这个按钮是装饰，用户只能刷新整页（还未必知道可以）',
    ).toHaveText('1 item', { timeout: 30_000 })
    await expect(
      page.getByRole('alert'),
      '恢复之后故障横幅还挂着 ⇒ 用户不敢相信眼前这份列表是新的',
    ).toHaveCount(0)
  } finally {
    await side.context.close()
  }

  // ---- (B) 真空态（一条工作流都没有的新账号）------------------------------
  const newcomer = await seedUser(nextTag('wf05e'))
  const fresh = await openAs(browser, newcomer.token)
  try {
    const { page } = fresh
    await page.goto(`${ctx.daemon.baseUrl}/workflows`)
    const empty = page.getByTestId('workflows-empty')
    await expect(
      empty,
      '新账号打开工作流页没有任何空态 ⇒ 第一屏是一片空白，用户不知道下一步该做什么',
    ).toBeVisible({ timeout: 60_000 })
    await expect(empty).toContainText('No workflows yet.')
    await expect(
      empty,
      '真空态少了引导说明 ⇒ 用户知道「没有」，但不知道工作流是用来干什么的',
    ).toContainText('Create a reusable automation, then refine its nodes and connections.')
    await expect(
      page.getByTestId('gallery-search'),
      '一条都没有还摆着搜索框 ⇒ 用户点进去搜什么都搜不到，以为界面坏了',
    ).toHaveCount(0)
    await expect(
      empty.getByRole('button', { name: 'Clear search', exact: true }),
      '真空态也挂着「清空搜索」⇒ 用户点了什么都不会发生（与无匹配空态混成了一种）',
    ).toHaveCount(0)

    // 真空态里的新建入口必须**可点且真的打开创建弹窗**——只渲染一个按钮不算出路。
    const newButton = page.getByTestId('workflow-new-button')
    await expect(newButton, '空列表上找不到新建入口 ⇒ 新用户第一屏就是死路').toBeVisible()
    await newButton.click()
    await expect(
      page.getByTestId('workflow-create-dialog'),
      '真空态的新建按钮点了没反应 ⇒ 新用户在第一屏就被卡死，且无从判断是自己点错了',
    ).toBeVisible()
  } finally {
    await fresh.context.close()
  }
})

// ---------------------------------------------------------------------------
// WF-50
// ---------------------------------------------------------------------------

test('WF-50 删除被引用的工作流：非终态任务与定时任务各自拒绝并说明原因，解引用后才放行', async ({
  browser,
}) => {
  // 这条用例要真的起一个任务并把它扣在运行中，比其余用例慢一些。实测墙钟仍在个位数
  // 秒级（本机 ~4s），所以它留在 PR 腿：与它同形的 `rfc319-agent-delete-and-refs.spec.ts`
  // 的 AGENT-11（同样起真任务 + hold 文件）也在 PR 腿。预算给到 240s 是为了兜住
  // 负载中的 CI 机器，不是这条用例的正常耗时。
  test.setTimeout(240_000)

  const tag = nextTag('wf50')
  const owner = await seedUser(tag)
  const prefix = `rfc319w-${tag}`

  const agent = await json<{ id: string }>(
    owner.token,
    '/api/agents',
    {
      method: 'POST',
      body: JSON.stringify({
        name: `${prefix}-agent`,
        description: 'RFC-319 workflow-in-use fixture',
        outputs: ['answer'],
        readonly: true,
        bodyMd: '',
      }),
    },
    'seed agent',
  )
  const workflow = await json<WorkflowDetailRow>(
    owner.token,
    '/api/workflows',
    {
      method: 'POST',
      body: JSON.stringify({
        name: `${prefix}-flow`,
        description: 'RFC-319 workflow delete-refusal fixture',
        definition: {
          $schema_version: 5,
          inputs: [{ kind: 'text', key: 'topic', label: 'Topic', required: true }],
          nodes: [
            { id: 'in_1', kind: 'input', inputKey: 'topic', position: { x: 0, y: 0 } },
            {
              id: 'agent_1',
              kind: 'agent-single',
              agentId: agent.id,
              agentName: `${prefix}-agent`,
              promptTemplate: 'Explain {{topic}} briefly.',
              position: { x: 320, y: 0 },
            },
            {
              id: 'out_1',
              kind: 'output',
              ports: [{ name: 'answer', bind: { nodeId: 'agent_1', portName: 'answer' } }],
              position: { x: 640, y: 0 },
            },
          ],
          edges: [
            {
              id: 'e_in_agent',
              source: { nodeId: 'in_1', portName: 'topic' },
              target: { nodeId: 'agent_1', portName: 'topic' },
            },
            {
              id: 'e_agent_out',
              source: { nodeId: 'agent_1', portName: 'answer' },
              target: { nodeId: 'out_1', portName: 'answer' },
            },
          ],
        },
      }),
    },
    'seed workflow',
  )

  // ---- (A) 非终态任务 ----------------------------------------------------
  // 先把一条任务**确定性**地扣在非终态：stub 起来后先落 `<hold>.started`
  // 再进等待循环（mode-slow.ts:62-73），看到它就说明这一回合确实在飞，不靠 sleep 猜时序。
  //
  // `.started` 先删掉：hold 的 env 是**整个 daemon**的，任何一次 stub 调用都会落这个
  // 文件。今天本文件只有这一处起任务，所以它必然是新鲜的；但只要以后有人在前面加一条
  // 会跑 agent 的用例，下面那条 poll 就会立刻返回 true，而「任务确实还在飞」这个前提
  // 就悄悄没了（之后的 409 断言仍然会因为任务已终态而红，只是红在离原因很远的地方）。
  rmSync(`${ctx.holdFile}.started`, { force: true })
  writeFileSync(ctx.holdFile, '')
  const task = await json<{ id: string; status: string }>(
    owner.token,
    '/api/tasks',
    {
      method: 'POST',
      body: JSON.stringify({
        workflowId: workflow.id,
        name: `${prefix}-live-task`,
        scratch: true,
        inputs: { topic: 'holding this turn open' },
      }),
    },
    'launch workflow task',
  )
  await expect
    .poll(() => existsSync(`${ctx.holdFile}.started`), {
      timeout: 150_000,
      intervals: [250, 500, 1000],
    })
    .toBe(true)
  const live = await json<{ status: string }>(
    owner.token,
    `/api/tasks/${task.id}`,
    undefined,
    'read live task',
  )
  expect(
    ['pending', 'running'],
    `任务没有停在非终态（实际 ${live.status}）⇒ 下面的「拒删」断言会变成空洞绿`,
  ).toContain(live.status)

  const refusedByTask = await deleteWorkflowRequest(owner, workflow)
  expect(
    refusedByTask.status,
    '还有任务在跑的工作流也能删 ⇒ 那条任务当场失去它的定义，用户看到的是一条无法解释的失败',
  ).toBe(409)
  expect((JSON.parse(refusedByTask.body) as RefusalBody).code).toBe('workflow-in-use')
  expect(
    (await raw(owner.token, `/api/workflows/${workflow.id}`)).status,
    '被拒的删除还是把工作流删了 ⇒ 引用检查跑在删除之后',
  ).toBe(200)

  const side = await openAs(browser, owner.token)
  try {
    const { page } = side
    await page.goto(`${ctx.daemon.baseUrl}/workflows/${workflow.id}`)
    await expect(page.getByRole('heading', { name: workflow.name, exact: true })).toBeVisible({
      timeout: 60_000,
    })

    const openDeleteConfirm = async () => {
      await openWorkflowActions(page)
      await page.getByTestId('workflow-delete-button').click()
      const dialog = page.getByRole('dialog', { name: 'Delete workflow' })
      await expect(dialog).toBeVisible()
      await page.getByTestId('confirm-input').fill(workflow.name)
      await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
      return dialog
    }

    let dialog = await openDeleteConfirm()
    await expect(
      dialog,
      '拒删之后对话框自己关了 ⇒ 用户看不到失败原因，只看到「什么都没发生」',
    ).toBeVisible()
    await expect(
      dialog,
      '界面上不说是「还有任务在引用」⇒ 用户会以为是权限或系统故障，跑去问管理员',
    ).toContainText('Tasks still reference this workflow; it cannot be deleted.')
    await expect(
      dialog,
      '下一步提示掉了 ⇒ 用户知道被拦，但要自己猜「先把那些任务收拾掉」',
    ).toContainText('Delete the referencing tasks first.')
    expect(new URL(page.url()).pathname, '拒删之后却离开了编辑器 ⇒ 用户以为删成功了').toBe(
      `/workflows/${workflow.id}`,
    )
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()

    // 任务落终态后这道闸必须放行——终态任务的工作流快照已冻结，继续拦着
    // 就是把工作流永久锁死。
    await json(owner.token, `/api/tasks/${task.id}/cancel`, { method: 'POST' }, 'cancel live task')
    rmSync(ctx.holdFile, { force: true })
    await expect
      .poll(
        async () =>
          (
            await json<{ status: string }>(
              owner.token,
              `/api/tasks/${task.id}`,
              undefined,
              'poll task',
            )
          ).status,
        { timeout: 120_000, intervals: [250, 500, 1000] },
      )
      .toMatch(/^(done|failed|canceled|interrupted)$/)

    // ---- (B) 定时任务 -----------------------------------------------------
    // 刻意用**停用**的定时任务：①它绝不会在用例期间自己触发，从而把这道闸与上面
    // 那条非终态任务闸彻底隔开；②它同时锁住一条更强的语义——引用判定不看 enabled。
    // 停用只是「现在不跑」，随时可以重新启用，那时引用早已悬空。
    const schedule = await json<{ id: string; name: string }>(
      owner.token,
      '/api/scheduled-tasks',
      {
        method: 'POST',
        body: JSON.stringify({
          name: `${prefix}-nightly`,
          launchKind: 'workflow',
          enabled: false,
          scheduleSpec: { kind: 'monthly', dayOfMonth: 28, at: '03:00', timezone: 'UTC' },
          launchPayload: {
            workflowId: workflow.id,
            name: `${prefix}-nightly-run`,
            scratch: true,
            inputs: { topic: 'scheduled' },
          },
        }),
      },
      'seed scheduled task',
    )

    const refusedBySchedule = await deleteWorkflowRequest(
      owner,
      await getWorkflow(owner.token, workflow.id),
    )
    expect(
      refusedBySchedule.status,
      '被定时任务引用的工作流也能删 ⇒ 到点触发只会失败，而定时任务是无人值守的，' +
        '没有人会看到那次失败',
    ).toBe(409)
    const scheduleBody = JSON.parse(refusedBySchedule.body) as RefusalBody
    expect(scheduleBody.code).toBe('workflow-scheduled-referenced')
    expect(
      scheduleBody.details?.visibleScheduled?.map((s) => s.name),
      '不说是哪条定时任务在引用 ⇒ 用户要在定时列表里一条条翻 payload 才能找到',
    ).toEqual([schedule.name])
    expect(
      scheduleBody.details?.hiddenCount,
      '把看不见的引用也算成 0 ⇒ 用户按名单改完仍然删不掉，且完全不知道为什么',
    ).toBe(0)

    await page.reload()
    await expect(page.getByRole('heading', { name: workflow.name, exact: true })).toBeVisible({
      timeout: 60_000,
    })
    dialog = await openDeleteConfirm()
    await expect(
      dialog,
      '界面上不说是「定时任务还指着它」⇒ 用户翻遍任务列表也找不到原因',
    ).toContainText('This workflow is still referenced by scheduled task(s)')
    await expect(dialog, '拒绝信息里不点名那条定时任务 ⇒ 用户无从下手').toContainText(
      `Referenced by: ${schedule.name}.`,
    )
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()

    // ---- (C) 负向对照：引用都解掉之后必须真的删得掉 -----------------------
    const scheduleGone = await raw(owner.token, `/api/scheduled-tasks/${schedule.id}`, {
      method: 'DELETE',
    })
    expect(scheduleGone.status, `删除夹具定时任务失败：${scheduleGone.body}`).toBe(204)

    await page.reload()
    await expect(page.getByRole('heading', { name: workflow.name, exact: true })).toBeVisible({
      timeout: 60_000,
    })
    await openWorkflowActions(page)
    await page.getByTestId('workflow-delete-button').click()
    const finalDialog = page.getByRole('dialog', { name: 'Delete workflow' })
    await page.getByTestId('confirm-input').fill(workflow.name)
    await finalDialog.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(
      page,
      '引用全部解掉之后还是删不掉 ⇒ 「引用拒删」变成永久锁死，这个工作流再也清理不了',
    ).toHaveURL(/\/workflows(\?.*)?$/, { timeout: 30_000 })
    expect(
      (await raw(owner.token, `/api/workflows/${workflow.id}`)).status,
      '界面跳走了但服务端还在 ⇒ 「删除」只是前端把它藏起来了',
    ).toBe(404)
  } finally {
    await side.context.close()
  }
})
