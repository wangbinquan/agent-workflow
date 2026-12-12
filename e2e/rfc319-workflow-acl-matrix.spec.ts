// RFC-319 —— 工作流启动深链、只读权限、副本复制、ACL 面板与内置工作流 e2e
//（WF-06 / WF-08 / WF-48 / WF-51 / WF-53）。
// Split from `e2e/rfc319-workflow-list-and-acl.spec.ts` (RFC-696 T3c) so both halves run in
// parallel across Playwright shards with zero assertion reduction.
import { expect, test } from '@playwright/test'

import {
  BUILTIN_FUSION_WORKFLOW_ID,
  BUILTIN_FUSION_WORKFLOW_NAME,
  createRfc319WorkflowListHarness,
  type RefusalBody,
} from './helpers/rfc319WorkflowList'

test.setTimeout(120_000)

const ctx = createRfc319WorkflowListHarness({ slowHold: false })
const {
  raw,
  nextTag,
  seedUser,
  seedWorkflow,
  getWorkflow,
  listWorkflows,
  saveWorkflow,
  deleteWorkflowRequest,
  putAcl,
  makePublicForThisTest,
  workflowsOwnedBy,
  openAs,
  metaChips,
  badgeChips,
  openWorkflowActions,
  openWorkflowAcl,
} = ctx

test.beforeAll(() => ctx.setup())
test.afterEach(() => ctx.cleanupPublicised())
test.afterAll(() => ctx.teardown())

// ---------------------------------------------------------------------------
// WF-06
// ---------------------------------------------------------------------------

test('WF-06 卡片「启动」深链：跳到任务向导且工作流已预选，不用再挑一次', async ({ browser }) => {
  const tag = nextTag('wf06')
  const owner = await seedUser(tag)
  const target = await seedWorkflow(owner, `rfc319w-${tag}-target`, 'launched from the card', 1)
  // 第二条只为制造「挑错的可能」：预选若丢了，用户回到第一步面对的是一个多选项的
  // 下拉，而不是一个显而易见的唯一答案。
  const decoy = await seedWorkflow(owner, `rfc319w-${tag}-decoy`, 'must not be preselected', 1)

  const side = await openAs(browser, owner.token)
  try {
    const { page } = side
    await page.goto(`${ctx.daemon.baseUrl}/workflows`)
    const launch = page.getByTestId(`workflow-card-${target.name}-launch`)
    await expect(
      launch,
      '卡片上没有「启动」⇒ 用户要先点进编辑器再找启动键，从「我要跑这个」到跑起来多了两步',
    ).toBeVisible({ timeout: 60_000 })
    await launch.click()

    await page.waitForURL(/\/tasks\/new/, { timeout: 30_000 })
    const search = new URL(page.url()).searchParams
    expect(
      search.get('kind'),
      '深链没带执行方式 ⇒ 向导会落到默认那一档，用户点的是「启动这个工作流」，' +
        '到手的却是另一种任务',
    ).toBe('workflow')
    expect(
      search.get('workflow'),
      '深链没带工作流 id ⇒ 用户落到向导还得自己再挑一次；装了几十个工作流的实例上他多半会挑错',
    ).toBe(target.id)

    // 带对象的深链必须**跳过**第一步（tasks.new.tsx:274-283）：停在第一步等于白点一次。
    await expect(
      page.getByTestId('task-wizard'),
      '向导没渲染出来 ⇒ 「启动」把用户送到了一个空白页',
    ).toBeVisible({ timeout: 30_000 })
    const back = page.getByTestId('stepper-back')
    await expect(
      back,
      '深链之后仍停在第一步（没有「上一步」可点）⇒ 预选等于没做，用户还是要自己挑一次',
    ).toBeVisible()

    // 退回第一步，确认预选**真的**落在这个工作流上，而不是只在 URL 里躺着。
    await back.click()
    const picker = page.getByTestId('wizard-object-workflow')
    await expect(picker, '第一步没有工作流选择器 ⇒ 无法复核预选到底落在谁身上').toBeVisible()
    await expect(
      picker,
      '选择器里显示的不是卡片上那个工作流 ⇒ 用户会照着向导一路点下去，跑起来的却是别的流程',
    ).toContainText(target.name)
    await expect(picker, '选择器里显示的是另一个工作流 ⇒ 深链把用户送错了对象').not.toContainText(
      decoy.name,
    )
  } finally {
    await side.context.close()
  }
})

// ---------------------------------------------------------------------------
// WF-08
// ---------------------------------------------------------------------------

test('WF-08 无 workflows:create/update 权限：列表没有新建入口，编辑器只读且整场零写请求', async ({
  browser,
}) => {
  const tag = nextTag('wf08')
  const owner = await seedUser(tag)
  const guest = await seedUser(nextTag('wf08g'), 'guest')
  const shared = await seedWorkflow(owner, `rfc319w-${tag}-shared`, 'readable by everyone', 2)
  // guest 预设没有 `resource-acl:private`，所以只有 public 行对他可见
  // （permission.ts:914-922 / resourceAccessPolicy.ts:99）。
  await makePublicForThisTest(owner, shared.id)

  const side = await openAs(browser, guest.token)
  try {
    const { page } = side

    // 整场会话里，任何对**工作流域**的写请求都记下来。全程必须一条都没有。
    const writes: string[] = []
    page.on('request', (request) => {
      const pathname = new URL(request.url()).pathname
      if (!pathname.startsWith('/api/workflows')) return
      const method = request.method()
      if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return
      writes.push(`${method} ${pathname}`)
    })

    // ---- 列表面 -----------------------------------------------------------
    await page.goto(`${ctx.daemon.baseUrl}/workflows`)
    await expect(
      page.getByTestId(`workflow-card-${shared.name}`),
      '公开工作流对无写权用户不可见 ⇒ 只读账号连「看」都做不到，权限档位失去意义',
    ).toBeVisible({ timeout: 60_000 })
    await expect(
      page.getByTestId('workflow-new-button'),
      '没有创建权限却渲染新建入口 ⇒ 用户填完一整个表单才在提交时吃 403',
    ).toHaveCount(0)
    await expect(
      page.getByTestId(`workflow-card-${shared.name}-launch`),
      'guest 没有 tasks:execute 却看得到「启动」⇒ 点下去落到一个他无权提交的向导',
    ).toHaveCount(0)

    // ---- 编辑器面 ---------------------------------------------------------
    await page.goto(`${ctx.daemon.baseUrl}/workflows/${shared.id}`)
    await expect(page.getByRole('heading', { name: shared.name, exact: true })).toBeVisible({
      timeout: 60_000,
    })
    await expect(
      page.getByTestId('workflow-readonly-badge'),
      '只读用户看不到任何只读说明 ⇒ 他会以为界面坏了（拖不动、改不了，却没人告诉他为什么）',
    ).toBeVisible({ timeout: 30_000 })
    await expect(
      page.locator('.editor-sidebar'),
      '只读编辑器仍渲染出节点调色板 ⇒ 用户拖一个节点上去，得到的是一个永远保存不了的草稿',
    ).toHaveCount(0)
    await expect(
      page.getByTestId('workflow-undo'),
      '只读编辑器仍渲染撤销 / 重做 ⇒ 那两个键操作的是一份没人会接收的本地改动',
    ).toHaveCount(0)
    await expect(page.getByTestId('workflow-redo')).toHaveCount(0)
    await expect(
      page.getByTestId('workflow-validate'),
      'guest 没有 workflows:execute 却看得到「校验」⇒ 点下去只会拿到 403',
    ).toHaveCount(0)

    // 点一下画布上的节点：只读态下不能弹出任何可编辑的 Inspector。
    const node = page.locator('.canvas-node').first()
    await expect(node, '画布没渲染出节点 ⇒ 下面的 Inspector 断言会变成空洞绿').toBeVisible({
      timeout: 30_000,
    })
    await node.click()
    await expect(
      page.locator('[data-inspector-content]'),
      '只读用户点节点仍打开 Inspector ⇒ 他会在里面改一通字段，直到保存才发现全部白改',
    ).toHaveCount(0)
    await expect(page.getByTestId('workflow-editor-inspector-surface')).toHaveCount(0)

    // More 里只应剩下导出：改名 / 删除 / 权限 / 复制四项都够不着。
    const actions = await openWorkflowActions(page)
    await expect(
      actions.getByTestId('workflow-rename-button'),
      '无写权用户点得到「改名」⇒ 那是一个必然 403 的按钮',
    ).toHaveCount(0)
    await expect(
      actions.getByTestId('workflow-delete-button'),
      '无删除权用户点得到「删除」⇒ 最不可逆的动作挂在一个没有权限的账号上',
    ).toHaveCount(0)
    await expect(
      actions.getByTestId('workflow-acl-button'),
      '无 workflows:update 却点得到「权限」⇒ 面板打开也存不了，是个坏掉的入口',
    ).toHaveCount(0)
    await expect(
      actions.getByTestId('workflow-copy-action'),
      '无 workflows:create 却点得到「复制」⇒ 复制会在 POST 时 403',
    ).toHaveCount(0)
    await expect(
      actions.getByTestId('export-package-workflow'),
      '只读用户连导出都没有 ⇒ More 是一个空菜单，那个按钮不如不放',
    ).toBeVisible()

    // ---- 整场零写请求 ------------------------------------------------------
    // 「只读」不是「按钮灰了」，是「一发写请求都没有」。heal 自动保存在用户毫无
    // 动作时就会发出去（workflows.edit.tsx:389-415 的双重守卫正是为它加的），
    // 所以这条断言必须覆盖**整场会话**，而不是某一次点击。
    await page.waitForTimeout(2_000)
    expect(
      writes,
      '无写权用户的会话里出现了对工作流的写请求 ⇒ 那多半是打开页面就自动发出的 heal 保存，' +
        '用户什么都没做就吃一个 403（文案还说这份工作流可能已删除）',
    ).toEqual([])
  } finally {
    await side.context.close()
  }
})

// ---------------------------------------------------------------------------
// WF-48
// ---------------------------------------------------------------------------

test('WF-48 只读授权者另存为私有副本：精确修订版围栏拦下陈旧复制，成功的副本归自己且原作者看不见', async ({
  browser,
}) => {
  const tag = nextTag('wf48')
  const alice = await seedUser(`${tag}-a`)
  const carol = await seedUser(`${tag}-c`)
  const source = await seedWorkflow(alice, `rfc319w-${tag}-source`, 'alice keeps the original', 2)
  const granted = await putAcl(alice, source.id, {
    grants: [{ userId: carol.userId, level: 'read' }],
  })
  expect(granted.status, `授权 carol 失败：${granted.body}`).toBe(200)

  // ---- (A) 精确修订版围栏：版本对、哈希错，也必须整笔拒绝 -----------------
  // RFC-199 B3 的原话是「版本单独不足以做防御性对账」。围栏若只比版本，
  // 用户复制的就可能是一份与屏幕上不同的内容，而且没有任何提示。
  const current = await getWorkflow(carol.token, source.id)
  const tamperedHash = `${current.snapshotHash.startsWith('a') ? 'b' : 'a'}${current.snapshotHash.slice(1)}`
  const staleCopy = await raw(carol.token, `/api/workflows/${source.id}/copy`, {
    method: 'POST',
    body: JSON.stringify({
      expectedVersion: current.version,
      expectedSnapshotHash: tamperedHash,
    }),
  })
  expect(
    staleCopy.status,
    '版本号对上、内容哈希对不上也照复制 ⇒ 围栏只比了版本，用户复制到的可能是另一份内容',
  ).toBe(409)
  expect((JSON.parse(staleCopy.body) as RefusalBody).code).toBe('resource-operation-stale')
  expect(
    (await workflowsOwnedBy(carol)).length,
    '被拒的复制仍然建出了一行 ⇒ 围栏检查跑在写入之后',
  ).toBe(0)

  // ---- (B) 浏览器面：在途复制遭遇并发保存，错误必须停在弹窗里 -------------
  const side = await openAs(browser, carol.token)
  try {
    const { page } = side

    // carol 是只读授权者：整场会话对**源工作流**的写请求必须为零。
    // 「另存为副本」正是 RFC-324 给她的逃生出口，它不能顺手把源工作流写脏。
    const sourceWrites: string[] = []
    page.on('request', (request) => {
      const pathname = new URL(request.url()).pathname
      if (pathname !== `/api/workflows/${source.id}`) return
      const method = request.method()
      if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return
      sourceWrites.push(`${method} ${pathname}`)
    })

    await page.goto(`${ctx.daemon.baseUrl}/workflows/${source.id}`)
    await expect(
      page.getByTestId('workflow-readonly-badge'),
      '只读授权者的编辑器没有落到只读态 ⇒ 后面「复制是他唯一出路」的前提就不成立',
    ).toBeVisible({ timeout: 60_000 })

    // 复制的入口挂 `workflows:create`，**不**挂行级写权——这是只读者唯一的出路。
    let actions = await openWorkflowActions(page)
    await expect(
      actions.getByTestId('workflow-copy-action'),
      '只读授权者连「复制」都没有 ⇒ 除了求人升档他无路可走，' +
        '而 acl.levelDescription.read 逐字承诺了 copy',
    ).toBeVisible()

    // 真实竞态：把这一发 POST 扣在网络层，期间由 alice 推进一次版本，再放行。
    // 客户端此刻手里的 expectedVersion 已经过期——这是「屏幕上那一版」与「服务端
    // 那一版」分叉的确切时刻。
    let raced = false
    await page.route(
      (url) => url.pathname === `/api/workflows/${source.id}/copy`,
      async (route) => {
        if (raced || route.request().method() !== 'POST') {
          await route.continue()
          return
        }
        raced = true
        const bumped = await saveWorkflow(alice, await getWorkflow(alice.token, source.id), {
          description: 'alice edits it while carol is copying',
        })
        expect(bumped.status, `制造并发保存失败：${bumped.body}`).toBe(200)
        await route.continue()
      },
    )

    await actions.getByTestId('workflow-copy-action').click()
    // 按 class 而不是 role：编辑器整棵树都在 `ManagedLiveRegionProvider` 里，
    // NoticeBanner 在那种情况下**故意不挂** `role="alert"`（改由统一的 live region
    // 播报，见 NoticeBanner.tsx:103），所以 `getByRole('alert')` 在编辑器内一定落空。
    const copyBanner = actions.locator('.notice-banner--error')
    await expect(
      copyBanner,
      '复制被服务端拒绝，弹窗里却什么都不显示 ⇒ 用户看到的是「点了没反应」，' +
        '他会再点一次（或者以为已经复制好了）',
    ).toBeVisible({ timeout: 30_000 })
    await expect(
      copyBanner,
      '拒绝原因不说是「资源已变化」⇒ 用户不知道该刷新重来，只会反复点同一个按钮',
    ).toContainText('The resource changed since this operation started; refresh and retry.')
    expect(new URL(page.url()).pathname, '复制失败却把用户导航走了 ⇒ 他会以为副本已经建好了').toBe(
      `/workflows/${source.id}`,
    )
    expect(
      (await workflowsOwnedBy(carol)).length,
      '被拒的复制仍然建出了一行 ⇒ 用户手里多了一份他并不知情、内容也不确定的副本',
    ).toBe(0)

    // ---- (C) 刷新后重来：副本归自己、私有、v1，且原作者看不见 -------------
    await page.unroute((url) => url.pathname === `/api/workflows/${source.id}/copy`)
    await page.reload()
    await expect(page.getByTestId('workflow-readonly-badge')).toBeVisible({ timeout: 60_000 })
    actions = await openWorkflowActions(page)
    const copyResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === `/api/workflows/${source.id}/copy`,
    )
    await actions.getByTestId('workflow-copy-action').click()
    expect(
      (await copyResponse).status(),
      '刷新之后同一笔复制还是不放行 ⇒ 「围栏拒绝」变成了永久锁死，只读者永远拿不到副本',
    ).toBe(201)

    const copies = await workflowsOwnedBy(carol)
    expect(copies.length, '复制成功了但 carol 名下没有这一行 ⇒ 副本没落到她名下').toBe(1)
    const copy = copies[0] as WorkflowRow
    expect(
      copy.ownerUserId,
      '副本的归属人不是复制的人 ⇒ 他改不了自己刚复制出来的东西（治理权仍在原主人手上）',
    ).toBe(carol.userId)
    expect(
      copy.visibility,
      '副本默认公开 ⇒ 一次「另存为副本」把别人的私有工作流内容广播给了全平台',
    ).toBe('private')
    expect(copy.version, '副本不是从 v1 开始 ⇒ 它带着源工作流的历史，版本号失去意义').toBe(1)
    expect(
      copy.name,
      '副本没有可区分的名字 ⇒ 列表里出现两行同名工作流，用户分不清哪个是自己的',
    ).toBe(`${source.name}-copy`)
    await expect(page, '复制成功后没有跳到副本 ⇒ 用户以为什么都没发生，回头会再复制一次').toHaveURL(
      `${ctx.daemon.baseUrl}/workflows/${copy.id}`,
    )
    await expect(
      page.getByTestId('workflow-readonly-badge'),
      '自己的副本还是只读 ⇒ 这个逃生出口通向的是另一间同样锁着的屋子',
    ).toHaveCount(0, { timeout: 30_000 })

    expect(
      (await raw(alice.token, `/api/workflows/${copy.id}`)).status,
      '原作者看得见别人复制出去的私有副本 ⇒ 复制把 ACL 一起继承过来了',
    ).toBe(404)

    expect(
      sourceWrites,
      '只读授权者的复制过程往源工作流发了写请求 ⇒ 「另存为副本」把别人的原件改脏了',
    ).toEqual([])
  } finally {
    await side.context.close()
  }
})

// ---------------------------------------------------------------------------
// WF-51
// ---------------------------------------------------------------------------

test('WF-51 工作流权限面板：授权让对方看得见但改不动、移交归属把治理权换手、撤销后回到与不存在同形', async ({
  browser,
}) => {
  const tag = nextTag('wf51')
  const alice = await seedUser(`${tag}-a`)
  const carol = await seedUser(`${tag}-c`)
  const wf = await seedWorkflow(alice, `rfc319w-${tag}-flow`, 'alice owns this', 2)

  const aliceSide = await openAs(browser, alice.token)
  const carolSide = await openAs(browser, carol.token)
  try {
    const alicePage = aliceSide.page
    const carolPage = carolSide.page

    // ---- (1) 授权之前：陌生人既看不见，直链也与「不存在」逐字同形 ---------
    await carolPage.goto(`${ctx.daemon.baseUrl}/workflows`)
    await expect(
      carolPage.getByTestId('workflows-empty'),
      'carol 的列表不是空的 ⇒ 夹具前提不成立（她本来就不该看见任何东西）',
    ).toBeVisible({ timeout: 60_000 })

    const denialShownTo = async (id: string): Promise<string> => {
      await carolPage.goto(`${ctx.daemon.baseUrl}/workflows/${id}`)
      const banner = carolPage.getByRole('alert').first()
      await expect(banner).toBeVisible({ timeout: 30_000 })
      // 名字不得出现在任何位置（标题、面包屑、错误详情）。
      await expect(carolPage.getByText(wf.name)).toHaveCount(0)
      return (await banner.innerText()).trim()
    }
    const hiddenButReal = await denialShownTo(wf.id)
    const neverExisted = await denialShownTo('01JZZZZZZZZZZZZZZZZZZZZZZZ')
    expect(
      hiddenButReal,
      '私有工作流的直链必须与「这个 id 从来不存在」逐字同形；两者一旦不同，' +
        'id 的存在性就从错误信息里泄漏出去了（403 本身就是「它存在」的信号）',
    ).toBe(neverExisted)

    // ---- (2) alice 在面板里把 carol 加进来 --------------------------------
    await alicePage.goto(`${ctx.daemon.baseUrl}/workflows/${wf.id}`)
    const aclDialog = await openWorkflowAcl(alicePage)
    // 用完整用户名搜：本文件每条用例都种用户，共同前缀会命中一大票人，
    // 结果列表一旦被截断，要点的那一条就不在里面了。
    await aclDialog.getByTestId('acl-members-input').fill(carol.username)
    // 结果列表是 portal 到 document.body 的，所以按 page 而不是 dialog 定位。
    await alicePage.getByTestId(`acl-members-option-${carol.username}`).click()
    await alicePage.getByTestId('acl-save').click()
    await expect(
      alicePage.getByTestId('acl-panel'),
      '保存成功后弹窗还挂着 ⇒ 用户不知道到底存没存上，会再点一次',
    ).toHaveCount(0)

    // ---- (3) 被授权者：看得见、进得去、改不动 ------------------------------
    await carolPage.goto(`${ctx.daemon.baseUrl}/workflows`)
    await expect(
      carolPage.getByTestId(`workflow-card-${wf.name}`),
      '授权之后对方的列表里还是没有这张卡片 ⇒ 授权等于没做，用户会反复重授',
    ).toBeVisible({ timeout: 60_000 })
    await expect
      .poll(() => badgeChips(carolPage, wf.name), {
        message: '别人共享给我的工作流不标出归属人 ⇒ 我看到一份来路不明的东西，出问题也不知道找谁',
      })
      .toEqual(['Private', alice.username])

    await carolPage.goto(`${ctx.daemon.baseUrl}/workflows/${wf.id}`)
    await expect(
      carolPage.getByTestId('workflow-readonly-badge'),
      '被授权者的编辑器没有只读标记 ⇒ 他会改一通，直到保存才发现全部白改',
    ).toBeVisible({ timeout: 60_000 })
    let carolActions = await openWorkflowActions(carolPage)
    await expect(
      carolActions.getByTestId('workflow-rename-button'),
      '只读授权者点得到「改名」⇒ 改名是治理动作，它必然 403，这个入口是坏的',
    ).toHaveCount(0)

    // 权限面板对被授权者必须是**只读视图**：他要看得到自己被谁、以什么档位授权，
    // 但不能改。藏起来更糟——那样他连「我为什么改不了」都无从得知。
    const carolAcl = await openWorkflowAcl(carolPage)
    await expect(carolAcl.getByTestId('acl-owner-row')).toContainText(alice.username)
    await expect(
      carolAcl.getByTestId('acl-save'),
      '被授权者的权限面板里有保存键 ⇒ 任何被授权的人都能改授权名单，授权就没有边界了',
    ).toHaveCount(0)
    await expect(
      carolAcl.getByTestId('acl-transfer-owner'),
      '被授权者点得到「移交归属」⇒ 他可以把别人的资源转到自己名下',
    ).toHaveCount(0)
    await expect(
      carolAcl.getByTestId(`acl-grant-${carol.userId}`),
      '被授权者在面板里看不到自己的档位 ⇒ 他不知道自己是只读还是可编辑，' + '只能靠试出来',
    ).toContainText('Read-only')
    // 面板的页脚按钮与 Dialog 自带的 × 都叫 "Close"，按 role 取会命中两个；
    // 这里只是收拾弹窗，不是判据，用 Escape 最省事。
    await carolPage.keyboard.press('Escape')
    await expect(carolPage.getByTestId('acl-panel')).toHaveCount(0)

    // ⚠️ 治理闸的**服务端**兜底。前台仍然把「删除」渲染给了这个只读授权者
    // （workflows.edit.tsx:312 的 canDelete 只看方法级权限点 `workflows:delete`，
    // 而 user 预设人人都有），所以他点得到、也能把名字敲对。这里断言的是：即便
    // 走到那一步，服务端也必须整笔拒绝并说明理由。这条断言若红掉，任何被授权的人
    // 都能把别人的工作流删掉——那是本行最贵的一种损失。
    await openWorkflowActions(carolPage)
    await carolPage.getByTestId('workflow-delete-button').click()
    const carolDelete = carolPage.getByRole('dialog', { name: 'Delete workflow' })
    await expect(carolDelete).toBeVisible()
    await carolPage.getByTestId('confirm-input').fill(wf.name)
    await carolDelete.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(
      carolDelete,
      '被授权者的删除被静默吞掉 ⇒ 他不知道是没删成还是删成了',
    ).toContainText(
      'Deleting, renaming, transferring and permission changes are reserved for the resource owner.',
    )
    expect(
      (await raw(alice.token, `/api/workflows/${wf.id}`)).status,
      '被授权者真的把别人的工作流删掉了 ⇒ 授权把治理权也一起交出去了',
    ).toBe(200)
    await carolPage.getByRole('button', { name: 'Cancel', exact: true }).click()

    // ---- (3b) write 档：能改内容，但**依然**删不掉 ------------------------
    // 为什么必须单独有这一段：上面那条走的是 `read` 档，而对 read 档来说
    // 「内容写门」与「治理门」**同时**为假——把治理判据误写成内容写判据
    //（`canGovernAccess` → `canEditAccess`，services/workflow.ts:1069）拦得住它，
    // 于是那条断言分辨不出这个错误（实测：只做这一处变异，上面整段照样绿）。
    // 唯一能分辨的是 `write` 档：它该能改内容、但绝不该能删。RFC-324 刚把授权拆成
    // 两档，这正是新引入、也最容易被写错的那一格——一个被请来帮忙改工作流的人，
    // 不该顺手就能把它删掉。
    await putAcl(alice, wf.id, { grants: [{ userId: carol.userId, level: 'write' }] })

    const beforeWrite = await getWorkflow(alice.token, wf.id)
    const writeContent = await saveWorkflow(carol, beforeWrite, {
      description: 'edited by a write-level grantee',
    })
    expect(
      writeContent.status,
      'write 档改不动内容 ⇒ 这一档等于没有，用户只能被迫转移归属或升成管理员',
    ).toBe(200)

    const afterWrite = await getWorkflow(alice.token, wf.id)
    const writeDelete = await deleteWorkflowRequest(carol, afterWrite)
    expect(
      writeDelete.status,
      'write 档把别人的工作流删掉了 ⇒ 「可编辑」被当成了「可治理」，' +
        '请来帮忙改一版的人顺手就能删掉整条工作流',
    ).toBe(403)
    expect((JSON.parse(writeDelete.body) as { code: string }).code).toBe(
      'resource-govern-owner-only',
    )
    expect(
      (await raw(alice.token, `/api/workflows/${wf.id}`)).status,
      '拒绝返回了 403，但行其实已经没了 ⇒ 拒绝只是个门面',
    ).toBe(200)

    // 复原成 read 档，后面的移交段沿用原来的前提。
    await putAcl(alice, wf.id, { grants: [{ userId: carol.userId, level: 'read' }] })

    // 上面两次 putAcl 是**经 API** 改的，每次都会推进 aclRevision；而 alice 这一页的
    // 权限面板还揣着打开时那一版。ACL 的写是带 OCC 围栏的（expectedAclRevision），
    // 所以不刷新就去点「移交归属」，那次 PUT 会被服务端按陈旧修订拒掉——表现为
    // 「点了没反应、归属人没换」，而不是任何报错。这不是产品缺陷，是本用例自己在
    // 背后动了状态，必须让页面重新取一次。
    await alicePage.reload()

    // ---- (4) 移交归属：治理权真的换手，前任自动降为只读 --------------------
    const transferPanel = await openWorkflowAcl(alicePage)
    await transferPanel.getByTestId('acl-transfer-owner').click()
    const transferDialog = alicePage.getByTestId('acl-transfer-dialog')
    await expect(transferDialog).toBeVisible()
    await transferDialog.getByTestId('acl-transfer-input').fill(carol.username)
    await alicePage.getByTestId(`acl-transfer-option-${carol.username}`).click()
    await transferDialog.getByTestId('acl-transfer-confirm').click()

    // 移交之后面板**不关**（AclPanel.tsx:254-256），因为它刚在用户眼皮底下变了样。
    await expect(
      transferPanel.getByTestId('acl-owner-row'),
      '移交之后面板里的归属人没换 ⇒ 用户不知道移交到底成没成，会再移交一次',
    ).toContainText(carol.username, { timeout: 30_000 })
    await expect(
      transferPanel.getByTestId('acl-save'),
      '移交之后前任还能改授权名单 ⇒ 「移交」是假的，治理权没有真的换手',
    ).toHaveCount(0, { timeout: 30_000 })
    await expect(
      transferPanel.getByTestId('acl-transfer-owner'),
      '移交之后前任还能再移交一次 ⇒ 他可以把资源转给任何人，包括转回自己',
    ).toHaveCount(0)

    await alicePage.reload()
    await expect(
      alicePage.getByTestId('workflow-readonly-badge'),
      '移交之后前任的编辑器仍是可编辑态 ⇒ 他会继续改，而服务端已经不接受他的写了' +
        '（acl.transferHint 逐字承诺「你仍是被授权用户」，那就是只读档）',
    ).toBeVisible({ timeout: 60_000 })

    await carolPage.goto(`${ctx.daemon.baseUrl}/workflows/${wf.id}`)
    await expect(
      carolPage.getByTestId('workflow-readonly-badge'),
      '接手归属之后新主人还是只读 ⇒ 移交把资源交给了一个动不了它的人',
    ).toHaveCount(0, { timeout: 60_000 })
    carolActions = await openWorkflowActions(carolPage)
    await expect(
      carolActions.getByTestId('workflow-rename-button'),
      '新主人改不了名字 ⇒ 治理权只换了一半',
    ).toBeVisible()

    // ---- (5) 撤销授权：对方立刻回到「与不存在同形」------------------------
    const revokePanel = await openWorkflowAcl(carolPage)
    await revokePanel.getByTestId(`acl-members-remove-${alice.username}`).click()
    await carolPage.getByTestId('acl-save').click()
    await expect(carolPage.getByTestId('acl-panel')).toHaveCount(0)

    await alicePage.goto(`${ctx.daemon.baseUrl}/workflows`)
    await expect(
      alicePage.getByTestId(`workflow-card-${wf.name}`),
      '撤销授权之后对方的列表里还留着这张卡片 ⇒ 撤权是假的',
    ).toHaveCount(0, { timeout: 60_000 })
    await alicePage.goto(`${ctx.daemon.baseUrl}/workflows/${wf.id}`)
    const aliceBanner = alicePage.getByRole('alert').first()
    await expect(
      aliceBanner,
      '撤权之后直链还打得开 ⇒ 只是列表过滤了一下，资源本身还是敞开的',
    ).toBeVisible({ timeout: 30_000 })
    expect(
      (await aliceBanner.innerText()).trim(),
      '撤权后的直链与「这个 id 从来不存在」不同形 ⇒ 被撤权的人仍能从错误信息里确认' +
        '这份工作流存在',
    ).toBe(neverExisted)
  } finally {
    await aliceSide.context.close()
    await carolSide.context.close()
  }
})

// ---------------------------------------------------------------------------
// WF-53
// ---------------------------------------------------------------------------

test('WF-53 内置工作流 aw-skill-fusion：列表隐藏、改 / 删 / 复制 / 改权限一律拒绝，同名的用户自建工作流照常可见', async ({
  browser,
}) => {
  const tag = nextTag('wf53')
  const owner = await seedUser(tag)

  // ---- (A) 内建行确实在，只是不进用户列表 --------------------------------
  const builtin = await getWorkflow(owner.token, BUILTIN_FUSION_WORKFLOW_ID)
  expect(
    builtin.name,
    '内建融合工作流不在（或改了名）⇒ 夹具前提不成立，下面所有「隐藏 / 只读」断言都会变成空洞绿',
  ).toBe(BUILTIN_FUSION_WORKFLOW_NAME)
  expect(
    (await listWorkflows(owner.token)).map((w) => w.id),
    '框架自己要跑的基础设施出现在用户列表里 ⇒ 用户会去改它 / 删它，把融合功能弄坏',
  ).not.toContain(BUILTIN_FUSION_WORKFLOW_ID)

  // ---- (B) 四条写入面一律 403 builtin-readonly ---------------------------
  const write = await saveWorkflow(owner, builtin, { description: 'tampered' })
  expect(write.status, '内建工作流可以被保存 ⇒ 任何用户都能改掉框架赖以运行的定义').toBe(403)
  expect((JSON.parse(write.body) as RefusalBody).code).toBe('builtin-readonly')

  const remove = await deleteWorkflowRequest(owner, builtin)
  expect(remove.status, '内建工作流可以被删除 ⇒ 融合功能会在下一次使用时整条断掉').toBe(403)
  expect((JSON.parse(remove.body) as RefusalBody).code).toBe('builtin-readonly')

  const copied = await raw(owner.token, `/api/workflows/${BUILTIN_FUSION_WORKFLOW_ID}/copy`, {
    method: 'POST',
    body: JSON.stringify({
      expectedVersion: builtin.version,
      expectedSnapshotHash: builtin.snapshotHash,
    }),
  })
  expect(
    copied.status,
    '内建工作流可以被复制 ⇒ 用户列表里会冒出一份框架内部定义的副本，' +
      '它既没人维护、也会随框架升级而失效',
  ).toBe(403)
  expect((JSON.parse(copied.body) as RefusalBody).code).toBe('builtin-readonly')

  const reacl = await putAcl(owner, BUILTIN_FUSION_WORKFLOW_ID, { visibility: 'private' })
  expect(
    reacl.status,
    '内建工作流的可见性可以被改 ⇒ 有人把它转成私有，别人的融合任务当场 404',
  ).toBe(403)
  expect((JSON.parse(reacl.body) as RefusalBody).code).toBe('builtin-readonly')

  // ---- (C) 判别式是 `builtin` 列，不是名字 -------------------------------
  const side = await openAs(browser, owner.token)
  try {
    const { page } = side
    await page.goto(`${ctx.daemon.baseUrl}/workflows`)
    await expect(
      page.getByTestId('workflows-empty'),
      '一条工作流都没建，列表却不是空的 ⇒ 内建行漏进了用户列表',
    ).toBeVisible({ timeout: 60_000 })
    await expect(
      page.getByTestId(`workflow-card-${BUILTIN_FUSION_WORKFLOW_NAME}`),
      '内建融合工作流出现在卡片列表里 ⇒ 用户会点进去改它',
    ).toHaveCount(0)

    // 同名的**用户自建**工作流必须照常可见：RFC-104 把判别式从「owner + 保留名」
    // 换成 `builtin` 列，正是为了让这两件事不再纠缠。判别式若退化成按名字一刀切，
    // 用户建的这一条会凭空消失，而他完全不知道为什么。
    const mine = await seedWorkflow(owner, BUILTIN_FUSION_WORKFLOW_NAME, 'my own, same name', 1)
    await page.reload()
    const card = page.getByTestId(`workflow-card-${BUILTIN_FUSION_WORKFLOW_NAME}`)
    await expect(
      card,
      '用户自建的同名工作流也被隐藏了 ⇒ 保留名成了禁用名，用户建出来的东西凭空消失',
    ).toHaveCount(1, { timeout: 60_000 })
    expect(
      await metaChips(page, BUILTIN_FUSION_WORKFLOW_NAME),
      '列表里那张同名卡片不是用户自己那一行 ⇒ 隐藏与显示挑错了对象',
    ).toEqual(['1 node', 'v1'])
    // 卡片先用稳定 user id 占位，再由 owner lookup 异步换成用户名；断最终产品态，
    // 不能把查询尚未收敛的合法中间帧误报成 builtin 判别回归。
    await expect
      .poll(() => badgeChips(page, BUILTIN_FUSION_WORKFLOW_NAME), {
        timeout: 30_000,
        message: '用户自建行没有归属徽章 ⇒ 它被当成了框架资源',
      })
      .toEqual(['Private', owner.username])
    expect(
      (await listWorkflows(owner.token)).map((w) => w.id),
      '服务端集合里出现的不是用户自己那一行 ⇒ 名字与内建标记仍然纠缠在一起',
    ).toEqual([mine.id])
  } finally {
    await side.context.close()
  }
})
