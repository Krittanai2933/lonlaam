import type { Creator } from '@nampu/types'
import { call, expect, LN_NO_LUD21, LN_ZAP, seedCreator, seedProject, signInAs, test } from '../fixtures'

test('payout step: the hint names Wallet of Satoshi and a zap-only address saves', async ({ page }) => {
  const c = await seedCreator('Zap Editor')
  await call('PATCH', '/api/me', { token: c.token, body: { lightningAddress: null } })
  const p = await seedProject(c.token, { publish: false })
  await signInAs(page, c.token)
  await page.goto(`/projects/${p.id}/edit?step=4`)

  const field = page.getByLabel('Lightning address')
  await expect(page.getByText(/Wallet of Satoshi, Alby, Coinos/)).toBeVisible()

  await field.fill(LN_NO_LUD21)
  await field.press('Enter')
  await expect(page.getByRole('alert').getByText(/LUD-21.*Nostr zap/)).toBeVisible()

  await field.fill(LN_ZAP)
  await field.press('Enter')
  await expect(page.getByText('ตรวจสอบแล้ว รับ sats ได้')).toBeVisible()
  await expect.poll(async () => (await call<Creator>('GET', '/api/me', { token: c.token })).lightningAddress).toBe(LN_ZAP)
})
