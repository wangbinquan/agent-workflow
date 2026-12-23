// RFC-319 —— 首次安装管理员交接（IAM-01 / IAM-03）。
// Split from `e2e/identity-access.spec.ts` (RFC-696 T3c) so the bootstrap-mode
// daemon runs in isolation while the 5 default-daemon IAM tests adopt `sharedBasicTest`.

import { expect, test, type Page } from '@playwright/test'

import { startDaemon } from './harness'

test.setTimeout(90_000)

async function primeToken(page: Page, baseUrl: string, token: string): Promise<void> {
  await page.addInitScript(
    ({ url, tok }) => {
      window.localStorage.setItem('agent-workflow.baseUrl', url)
      window.localStorage.setItem('agent-workflow.token', tok)
      window.localStorage.setItem('aw-language', 'en-US')
    },
    { url: baseUrl, tok: token },
  )
}

test('RFC-319 IAM-01/03: the first-admin handoff creates a real account and retires itself', async ({
  page,
}) => {
  // `bootstrap` 模式刻意**不**替我们完成交接，留下那个一次性 token。
  const daemon = await startDaemon({ authMode: 'bootstrap' })
  try {
    // 没有凭据时，任何受保护页面都被拦到 /auth——不是白屏、也不是直接放进去。
    await page.goto(`${daemon.baseUrl}/agents`)
    await expect(page).toHaveURL(/\/auth/)

    // 带着一次性 token 走交接页。
    await primeToken(page, daemon.baseUrl, daemon.bootstrapToken ?? '')
    await page.goto(`${daemon.baseUrl}/setup/admin`)
    const submit = page.getByRole('button', { name: 'Complete secure handoff' })
    await expect(submit).toBeVisible()

    // The handoff used to disable this button for a short password while hiding
    // the minimum in an HTML attribute. Keep every rule visible, let a click
    // explain all missing fields, and report invalid values beside their inputs.
    await expect(
      page.getByText(
        'Use 1–64 lowercase letters or numbers; after the first character, - and _ are allowed.',
      ),
    ).toBeVisible()
    await expect(page.getByText('Use 1–128 characters.')).toBeVisible()
    await expect(
      page.getByText('Optional. Enter a valid email address with at most 254 characters.'),
    ).toBeVisible()
    await expect(page.getByText('Use 8–256 characters.')).toBeVisible()
    await expect(page.getByText('Enter the same password again.')).toBeVisible()
    await expect(submit).toBeEnabled()
    await submit.click()
    await expect(page.getByText('This field is required.')).toHaveCount(4)
    await expect(page.getByLabel(/^Username/)).toBeFocused()

    await page.getByLabel(/^Username/).fill('Invalid Username')
    await page.getByLabel(/^Display name/).fill('RFC-319 First Admin')
    await page.getByLabel(/^Email/).fill('not-an-email')
    await page.getByLabel(/^Password/).fill('short')
    await page.getByLabel(/^Confirm password/).fill('different')
    await expect(page.getByLabel(/^Username/)).toHaveAttribute('aria-invalid', 'true')
    await expect(page.getByLabel(/^Email/)).toHaveAttribute('aria-invalid', 'true')
    await expect(page.getByLabel(/^Password/)).toHaveAttribute('aria-invalid', 'true')
    await expect(page.getByText('Passwords do not match.')).toBeVisible()
    await submit.click()
    await expect(page).toHaveURL(/\/setup\/admin/)

    await page.getByLabel(/^Username/).fill('rfc319-first-admin')
    await page.getByLabel(/^Email/).fill('admin@example.com')
    await page.getByLabel(/^Password/).fill('Rfc319HandoffPass!1')
    await page.getByLabel(/^Confirm password/).fill('Rfc319HandoffPass!1')
    await submit.click()

    // 交接完成 ⇒ 落到登录页，并且明确告诉用户「拿刚建的账号登录」。
    await expect(page).toHaveURL(/\/auth\?setup=complete/)

    // 账号**真的建出来了**：用它登录拿得到会话。
    const login = await fetch(`${daemon.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'rfc319-first-admin',
        password: 'Rfc319HandoffPass!1',
      }),
    })
    expect(login.status, `新建管理员登录失败：${await login.text()}`).toBe(200)

    // 交接是**一次性**的。判据不是 /api/auth/bootstrap/status——那个端点要求
    // daemon 源身份（authRoutes.ts），而交接恰恰把那张一次性票退役了，所以交接之后
    // 它本就不再可调。真正该断言的是**那张票不能用了**：
    const retired = await fetch(`${daemon.baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${daemon.bootstrapToken ?? ''}` },
    })
    expect(
      retired.status,
      '交接完成后一次性 setup token 仍然可用 ⇒ 拿到过安装链接的人可以一直用它',
    ).not.toBe(200)

    // 而那一页对没有凭据的人也不再是入口（交接后前端已 clearToken）。
    await page.goto(`${daemon.baseUrl}/setup/admin`)
    await expect(page, '已经有管理员了却还能停在交接页 ⇒ 任何人都能再造一个管理员').toHaveURL(
      /\/auth/,
    )
  } finally {
    await daemon.stop()
  }
})
