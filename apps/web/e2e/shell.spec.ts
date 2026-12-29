import { expect, test } from '@playwright/test'

const demo = 'preview/aegis/#/incidents/synthetic-demo?version=1'

test('opens Home, skips repeated navigation, and follows the demo by keyboard', async ({ page, request, baseURL }) => {
  expect((await request.get('/preview/aegis/incidents/synthetic-demo?version=1')).status()).toBe(404)
  await page.goto('/preview/aegis/')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Replay lending decisions.')

  await page.keyboard.press('Tab')
  await expect(page.getByRole('link', { name: 'Skip to main content' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('main')).toBeFocused()
  await expect(page).toHaveURL(/\/preview\/aegis\/$/)
  await page.keyboard.press('Tab')
  await expect(page.getByRole('link', { name: 'Try demo' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(new URL(`/${demo}`, baseURL).href)
  await expect(page.getByRole('main')).toBeFocused()
  await expect(page.getByRole('heading', { name: 'Incident Replay' })).toBeVisible()
  await page.goBack()
  await expect(page.getByRole('heading', { name: 'Replay lending decisions.' })).toBeVisible()
})

test('loads and reloads a versioned direct link with only static requests', async ({ page, context, baseURL }) => {
  const unexpected: string[] = []
  const errors: Error[] = []
  page.on('pageerror', (error) => errors.push(error))

  await context.route('**/*', (route) => {
    const request = route.request()
    const { origin, pathname } = new URL(request.url())
    const staticPath = /^\/preview\/aegis\/(?:assets\/[^/]+\.(?:js|css))?$/.test(pathname)
    const staticType = ['document', 'script', 'stylesheet'].includes(request.resourceType())
    if (origin === baseURL && staticPath && staticType && request.method() === 'GET') {
      return route.continue()
    }

    unexpected.push(request.url())
    return route.abort()
  })

  const link = '/preview/aegis/#/incidents/another-fictional-incident?version=2'
  const response = await page.goto(link)
  expect(response?.ok()).toBe(true)
  await expect(page.getByRole('heading', { name: 'Incident Replay' })).toBeVisible()
  await expect(page.getByText('another-fictional-incident', { exact: true })).toBeVisible()
  await expect(page.getByText('2', { exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Skip to main content' }))
    .toHaveAttribute('href', '#/incidents/another-fictional-incident?version=2')
  await page.reload()
  await expect(page.getByText('another-fictional-incident', { exact: true })).toBeVisible()
  await expect(page.getByText('2', { exact: true })).toBeVisible()
  await page.getByRole('link', { name: 'Aegis Flow Lab home' }).click()
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Replay lending decisions.' })).toBeVisible()
  expect(unexpected).toEqual([])
  expect(errors).toEqual([])
})

test('shows the Home heading when returning from a long Replay', async ({ page }) => {
  const id = 'a'.repeat(256 - '#/incidents/?version=1'.length)
  await page.setViewportSize({ width: 320, height: 280 })
  await page.goto(`/preview/aegis/#/incidents/${id}?version=1`)
  await page.addStyleTag({ content: ':root { font: 24px monospace; }' })
  await expect(page.getByText(id, { exact: true })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)

  const back = page.getByRole('link', { name: 'Back to Home' })
  await back.scrollIntoViewIfNeeded()
  await expect(page.getByRole('heading', { name: 'Incident Replay' })).not.toBeInViewport()
  await back.click()
  await expect(page.getByRole('main')).toBeFocused()
  await expect(page.getByRole('heading', { name: 'Replay lending decisions.' })).toBeInViewport()
})

test('fits a narrow screen and offers light, dark, and system appearance', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 690 })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto('/preview/aegis/')
  const main = page.getByRole('main')
  const color = await main.evaluate((element) => getComputedStyle(element).color)
  const picker = page.getByRole('combobox', { name: 'Theme' })
  const themeLabel = page.getByText('Theme', { exact: true })
  await expect(themeLabel).toBeVisible()
  expect((await themeLabel.boundingBox())?.width).toBeGreaterThan(1)
  await expect(picker).toHaveValue('system')
  await page.emulateMedia({ colorScheme: 'light' })
  await expect(main).not.toHaveCSS('color', color)
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(main).toHaveCSS('color', color)
  await picker.selectOption('light')
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'light')
  await expect(main).not.toHaveCSS('color', color)
  await page.reload()
  await expect(picker).toHaveValue('light')
  await picker.selectOption('dark')
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark')
  await expect(main).toHaveCSS('color', color)

  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
  await expect(page.getByRole('link', { name: 'Try demo' })).toBeInViewport()
})

test('reflows 24px text and keeps the skip link inside narrow viewports', async ({ page }) => {
  const skip = page.getByRole('link', { name: 'Skip to main content' })

  for (const width of [305, 320, 500]) {
    await page.setViewportSize({ width, height: 690 })
    await page.goto('/preview/aegis/')
    await page.addStyleTag({ content: ':root { font: 24px monospace; }' })
    await expect(page.getByRole('combobox', { name: 'Theme' })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)

    await page.keyboard.press('Tab')
    await expect(skip).toBeFocused()
    await expect(skip).toBeInViewport({ ratio: 1 })
    await expect(skip).toHaveCSS('clip-path', 'none')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
  }
})

test('keeps enlarged comparison text inside its panel near the two-column breakpoint', async ({ page }) => {
  await page.setViewportSize({ width: 689, height: 690 })
  await page.goto('/preview/aegis/')
  await page.addStyleTag({ content: ':root { font: 32px monospace; }' })
  const panel = page.getByRole('region', { name: 'Two ways to run the same scenario' })
  await expect(panel).toBeVisible()
  const overflowingText = await panel.locator('h2, dt, dd, p').evaluateAll((elements) => (
    elements.filter((element) => element.scrollWidth > element.clientWidth).map((element) => element.textContent)
  ))
  expect(overflowingText).toEqual([])
})
