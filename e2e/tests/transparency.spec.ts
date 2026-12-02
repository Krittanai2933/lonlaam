import type { GetTransparencyResponse, LedgerEntry } from '@nampu/types'
import type { Page } from '@playwright/test'
import { call, expect, ownerLogin, PIXEL, seedCreator, signInAs, test, uid } from '../fixtures'

const baht = (satang: number) => `฿${(satang / 100).toLocaleString('en-US', { minimumFractionDigits: satang % 100 ? 2 : 0, maximumFractionDigits: 2 })}`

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
  await expect(row).toContainText('-฿350')
  await expect(row).toContainText('เซิร์ฟเวอร์และโดเมน')
  const segment = page.getByTestId('breakdown-THB').getByTitle(/^เซิร์ฟเวอร์และโดเมน/)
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
  const spentBefore = (await ledger(owner)).totals.THB.expense
  const title = `ค่าเซิร์ฟเวอร์ ${uid()}`
  const spent = page.getByTestId('totals-THB').locator('dd').nth(1)

  await signInAs(page, owner)
  await page.goto('/transparency')
  await expect(spent).toHaveText(baht(spentBefore))
  await page.evaluate(() => ((window as unknown as { __sameDocument: boolean }).__sameDocument = true))

  await page.getByRole('button', { name: 'เพิ่มรายการ' }).click()
  const form = page.getByRole('form', { name: 'เพิ่มรายการ' })
  await form.getByLabel('จำนวน').fill('123.45')
  await form.getByLabel('ชื่อรายการ').fill(title)
  await form.getByLabel('หมายเหตุ').fill('เดือนพฤศจิกายน')
  await form.locator('input[type=file]').setInputFiles({ name: 'receipt.png', mimeType: 'image/png', buffer: PIXEL })
  await expect(form.getByRole('img', { name: 'ใบเสร็จ' })).toBeVisible()
  await form.getByRole('button', { name: 'บันทึก' }).click()

  const row = page.getByTestId('ledger-entry').filter({ hasText: title })
  await expect(row).toContainText('-฿123.45')
  await expect(row.getByRole('link', { name: 'ดูใบเสร็จ' })).toHaveAttribute('href', /\/receipts\//)
  await expect(spent).toHaveText(baht(spentBefore + 12_345))

  await row.getByRole('button', { name: `แก้ไข ${title}` }).click()
  const editForm = page.getByRole('form', { name: `แก้ไข ${title}` })
  await expect(editForm.getByLabel('จำนวน')).toHaveValue('123.45')
  await editForm.getByLabel('จำนวน').fill('200')
  await editForm.getByRole('button', { name: 'บันทึก' }).click()
  await expect(row).toContainText('-฿200')
  await expect(spent).toHaveText(baht(spentBefore + 20_000))
  expect(await page.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument), 'no reload').toBe(true)
  await noHorizontalScroll(page)

  await page.reload()
  await expect(row).toContainText('-฿200')

  page.once('dialog', (d) => {
    expect(d.message()).toContain(title)
    void d.accept()
  })
  await row.getByRole('button', { name: `แก้ไข ${title}` }).click()
  await page.getByRole('form', { name: `แก้ไข ${title}` }).getByRole('button', { name: 'ลบรายการ' }).click()
  await expect(row).toHaveCount(0)
  await expect(spent).toHaveText(baht(spentBefore))
})

test('an empty ledger says so', async ({ page }) => {
  const empty: GetTransparencyResponse = { entries: [], sprinkleShare: { sats: 0, count: 0 }, totals: { SAT: { income: 0, expense: 0 }, THB: { income: 0, expense: 0 } } }
  await page.route('**/api/transparency', (r) => r.fulfill({ json: empty }))
  await page.goto('/transparency')
  await expect(page.getByText('ยังไม่มีรายการ เมื่อมีรายรับหรือรายจ่ายจะแสดงที่นี่')).toBeVisible()
  await expect(page.getByText('ยังไม่มีรายจ่าย')).toBeVisible()
  await expect(page.getByTestId('totals-SAT')).toContainText('0 sats')
  await expect(page.getByTestId('totals-THB')).toContainText('฿0')
})
