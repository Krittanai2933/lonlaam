import type { GetTransparencyResponse, LedgerEntry } from '@nampu/types'
import type { Page } from '@playwright/test'
import { call, expect, ownerLogin, PIXEL, seedCreator, seedProject, signInAs, test, uid, wallet } from '../fixtures'

const sats = (n: number) => `${n.toLocaleString('en-US')} sats`

const ledger = (token: string) => call<GetTransparencyResponse>('GET', '/api/transparency', { token })

async function noHorizontalScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no horizontal scroll').toBe(true)
}

test('anyone reads the ledger; only the platform owner gets edit controls', async ({ page }) => {
  const owner = await ownerLogin()
  const title = `ค่าโดเมน ${uid()}`
  const entry = await call<LedgerEntry>('POST', '/api/transparency/entries', {
    token: owner,
    body: { direction: 'expense', category: 'infra', amount: 35_000, currency: 'THB', occurredOn: '2026-11-01', title, note: 'lonlaam.com หนึ่งปี' },
  })

  await page.goto('/')
  await page.getByRole('link', { name: 'ดูว่าเงินถูกใช้ไปกับอะไร' }).click()
  await expect(page).toHaveURL(/\/transparency$/)
  await expect(page.getByRole('heading', { level: 1, name: 'เปิดบัญชีล้นหลาม' })).toBeVisible()
  const row = page.getByTestId('ledger-entry').filter({ hasText: title })
  await expect(row).toContainText('lonlaam.com หนึ่งปี')
  // --env dev pins BTC_THB_RATE_FIXED at ฿3,450,000: ฿350 is 10,144.93 sats, rounded half up.
  await expect(row).toContainText('-10,145 sats')
  await expect(row).toContainText('฿350')
  await expect(row).toContainText('1 BTC = ฿3,450,000')
  await expect(row).toContainText('เซิร์ฟเวอร์และโดเมน')
  const segment = page.getByTestId('breakdown').getByTitle(/^เซิร์ฟเวอร์และโดเมน/)
  await expect(segment).toBeVisible()
  expect(await segment.evaluate((el) => getComputedStyle(el).backgroundColor), 'segment is filled').not.toBe('rgba(0, 0, 0, 0)')
  await expect(page.getByRole('button', { name: 'เพิ่มรายการ' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /แก้ไข/ })).toHaveCount(0)
  await noHorizontalScroll(page)

  const creator = await seedCreator()
  await signInAs(page, creator.token)
  await page.reload()
  await expect(row).toBeVisible()
  await expect(page.getByRole('button', { name: 'เพิ่มรายการ' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /แก้ไข/ })).toHaveCount(0)

  const shell = await (await fetch('http://localhost:8787/transparency')).text()
  expect(shell).toContain('<meta property="og:title" content="เปิดบัญชีล้นหลาม">')
  expect(shell).toContain('/transparency">')

  await call('DELETE', `/api/transparency/entries/${entry.id}`, { token: owner })
})

test('the owner adds, edits and deletes an entry in place, and the totals follow', async ({ page }) => {
  const owner = await ownerLogin()
  const spentBefore = (await ledger(owner)).totals.expense
  const title = `ค่าเซิร์ฟเวอร์ ${uid()}`
  const spent = page.getByTestId('totals').locator('dd').nth(1)

  await signInAs(page, owner)
  await page.goto('/transparency')
  await expect(spent).toHaveText(sats(spentBefore))
  await page.evaluate(() => ((window as unknown as { __sameDocument: boolean }).__sameDocument = true))

  await page.getByRole('button', { name: 'เพิ่มรายการ' }).click()
  const form = page.getByRole('form', { name: 'เพิ่มรายการ' })
  await form.getByLabel('จำนวน').fill('123.45')
  await expect(form.getByTestId('rate')).toContainText('1 BTC = ฿3,450,000')
  await expect(form.getByTestId('rate-sats')).toHaveText('= 3,578 sats')
  await form.getByLabel('ชื่อรายการ').fill(title)
  await form.getByLabel('หมายเหตุ').fill('เดือนพฤศจิกายน')
  await form.locator('input[type=file]').setInputFiles({ name: 'receipt.png', mimeType: 'image/png', buffer: PIXEL })
  await expect(form.getByRole('img', { name: 'ใบเสร็จ' })).toBeVisible()
  await form.getByRole('button', { name: 'บันทึก', exact: true }).click()

  const row = page.getByTestId('ledger-entry').filter({ hasText: title })
  await expect(row).toContainText('-3,578 sats')
  await expect(row).toContainText('฿123.45')
  await expect(row.getByRole('link', { name: 'ดูใบเสร็จ' })).toHaveAttribute('href', /\/receipts\//)
  await expect(spent).toHaveText(sats(spentBefore + 3_578))

  await row.getByRole('button', { name: `แก้ไข ${title}` }).click()
  const editForm = page.getByRole('form', { name: `แก้ไข ${title}` })
  await expect(editForm.getByLabel('จำนวน')).toHaveValue('123.45')
  await expect(editForm.getByTestId('rate')).toContainText('อัตรา BTC/THB ที่บันทึกไว้')
  await editForm.getByLabel('จำนวน').fill('200')
  await editForm.getByRole('button', { name: 'ใช้อัตราของตัวเอง' }).click()
  await expect(editForm.getByLabel('อัตราของคุณ (บาทต่อ 1 BTC)')).toHaveValue('3450000')
  await editForm.getByLabel('อัตราของคุณ (บาทต่อ 1 BTC)').fill('4,000,000')
  await expect(editForm.getByTestId('rate-sats')).toHaveText('= 5,000 sats')
  await editForm.getByRole('button', { name: 'บันทึก', exact: true }).click()
  await expect(row).toContainText('-5,000 sats')
  await expect(row).toContainText('1 BTC = ฿4,000,000')
  await expect(spent).toHaveText(sats(spentBefore + 5_000))
  expect(await page.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument), 'no reload').toBe(true)
  await noHorizontalScroll(page)

  await page.reload()
  await expect(row).toContainText('-5,000 sats')

  page.once('dialog', (d) => {
    expect(d.message()).toContain(title)
    void d.accept()
  })
  await row.getByRole('button', { name: `แก้ไข ${title}` }).click()
  await page.getByRole('form', { name: `แก้ไข ${title}` }).getByRole('button', { name: 'ลบรายการ' }).click()
  await expect(row).toHaveCount(0)
  await expect(spent).toHaveText(sats(spentBefore))
})

test('an empty ledger says so', async ({ page }) => {
  const empty: GetTransparencyResponse = { entries: [], sprinkleShare: { sats: 0, count: 0 }, projects: [], totals: { income: 0, expense: 0, balance: 0 } }
  await page.route('**/api/transparency', (r) => r.fulfill({ json: empty }))
  await page.goto('/transparency')
  await expect(page.getByText('ยังไม่มีรายการ เมื่อมีรายรับหรือรายจ่ายจะแสดงที่นี่')).toBeVisible()
  await expect(page.getByText('ยังไม่มีรายจ่าย')).toBeVisible()
  await expect(page.getByTestId('totals').locator('dd')).toHaveText(['0 sats', '0 sats', '0 sats'])
})

test('when spending passes income, the card says the owner covered it instead of a negative balance', async ({ page }) => {
  const owner = await ownerLogin()
  const { totals } = await ledger(owner)
  // About max(balance, 0) + 60,000 sats at the dev rate (฿3,450,000/BTC, so 1 sat = 3.45 satang).
  const satang = Math.round((Math.max(totals.balance, 0) + 60_000) * 3.45)
  const entry = await call<LedgerEntry>('POST', '/api/transparency/entries', {
    token: owner,
    body: { direction: 'expense', category: 'infra', amount: satang, currency: 'THB', occurredOn: '2026-11-20', title: `ค่าเซิร์ฟเวอร์ทั้งปี ${uid()}` },
  })
  const after = await ledger(owner)
  expect(after.totals.balance).toBe(totals.balance - entry.amountSats)
  expect(after.totals.balance).toBeLessThan(0)

  await page.goto('/transparency')
  const card = page.getByTestId('totals')
  await expect(card).toContainText('เจ้าของออกเอง')
  await expect(card).not.toContainText('คงเหลือ')
  await expect(card.locator('dd').nth(2)).toHaveText(sats(-after.totals.balance))
  for (const dd of await card.locator('dd').allTextContents()) expect(dd).not.toContain('-')

  await call('DELETE', `/api/transparency/entries/${entry.id}`, { token: owner })
})

test("support to the platform's own project is automatic income that links to the project", async ({ page }) => {
  // --env dev sets TRANSPARENCY_PROJECTS to nampu-dev; the first test to need it creates it.
  const slug = 'nampu-dev'
  const read = () => call<GetTransparencyResponse>('GET', '/api/transparency')
  let before = await read()
  if (!before.projects.some((p) => p.slug === slug)) {
    await seedProject((await seedCreator()).token, { slug, title: 'น้ำพุ (dev)' })
    before = await read()
  }
  const project = before.projects.find((p) => p.slug === slug)!
  await wallet.payProject(slug, 21)
  await wallet.waitForRaised(slug, project.sats + 21)
  const after = await read()
  expect(after.projects.find((p) => p.slug === slug)).toEqual({ ...project, sats: project.sats + 21, supporters: project.supporters + 1 })
  expect(after.totals.income).toBe(before.totals.income + 21)

  await page.goto('/transparency')
  await expect(page.getByTestId('totals').locator('dd').first()).toHaveText(sats(after.totals.income))
  const line = page.getByTestId('auto-project')
  await expect(line).toContainText('อัตโนมัติ')
  await expect(line).toContainText(`${sats(project.sats + 21)} จากผู้สนับสนุน ${project.supporters + 1} คน`)
  await noHorizontalScroll(page)
  await line.getByRole('link', { name: `เงินสนับสนุนโปรเจกต์ ${project.title}` }).click()
  await expect(page).toHaveURL(new RegExp(`/p/${slug}$`))
})
