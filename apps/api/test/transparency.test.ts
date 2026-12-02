import type { GetBtcThbRateResponse, GetMeResponse, GetTransparencyResponse, LedgerEntry, UploadReceiptResponse } from '@nampu/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '../src/context'
import { creators, invoices, projects, sessions, sprinkles } from '../src/db/schema'
import worker from '../src/index'
import { sha256Hex } from '../src/lib/util'
import { memoryD1 } from './d1.mjs'

const OWNER = 'np_' + 'o'.repeat(43)
const OTHER = 'np_' + 'x'.repeat(43)

/** In-memory stand-in for the R2 binding: enough for putImage and the /media route. */
function memoryR2() {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>()
  return {
    objects,
    put: async (key: string, body: ReadableStream, opts: { httpMetadata: { contentType: string } }) => {
      objects.set(key, { bytes: new Uint8Array(await new Response(body).arrayBuffer()), contentType: opts.httpMetadata.contentType })
    },
    get: async (key: string) => {
      const o = objects.get(key)
      if (!o) return null
      return {
        body: o.bytes,
        size: o.bytes.length,
        httpEtag: '"e"',
        writeHttpMetadata: (h: Headers) => h.set('content-type', o.contentType),
      }
    },
  }
}

/** Bitkub's daily BTC_THB closes, in baht, keyed by UTC day; `null` makes the upstream fail. */
let closes: Record<string, number> | null

function bitkub(input: RequestInfo | URL) {
  const url = new URL(String(input))
  if (url.hostname !== 'api.bitkub.com' || closes === null) return Promise.reject(new TypeError('fetch failed'))
  const from = Number(url.searchParams.get('from'))
  const close = closes[new Date(from * 1000).toISOString().slice(0, 10)]
  const body = close === undefined ? { s: 'no_data', t: [], c: [] } : { s: 'ok', t: [from], c: [close] }
  return Promise.resolve(Response.json(body))
}

afterEach(() => vi.unstubAllGlobals())

let env: Env
let call: (method: string, path: string, opts?: { token?: string; body?: unknown; headers?: Record<string, string> }) => Promise<Response>

beforeEach(async () => {
  closes = { '2026-11-01': 3_450_000, '2026-11-03': 3_500_000, '2026-11-15': 2_000_000 }
  vi.stubGlobal('fetch', vi.fn(bitkub))
  const d1 = memoryD1()
  env = { DB: d1, MEDIA: memoryR2(), PLATFORM_OWNERS: 'someone-else, owner', TRANSPARENCY_PROJECTS: '', PUBLIC_ORIGIN: '', MEDIA_ORIGIN: '' } as unknown as Env
  const db = getDb(d1)
  const expiresAt = Date.now() + 60_000
  await db.insert(creators).values([{ id: 'owner' }, { id: 'other' }])
  await db.insert(sessions).values([
    { tokenHash: await sha256Hex(OWNER), creatorId: 'owner', expiresAt },
    { tokenHash: await sha256Hex(OTHER), creatorId: 'other', expiresAt },
  ])
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
  call = async (method, path, { token, body, headers = {} } = {}) =>
    worker.fetch(
      new Request(`http://localhost${path}`, {
        method,
        headers: {
          ...(body !== undefined && !(body instanceof Uint8Array) && { 'content-type': 'application/json' }),
          ...(token && { authorization: `Bearer ${token}` }),
          ...headers,
        },
        body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
      }) as Request<unknown, IncomingRequestCfProperties>,
      env,
      ctx,
    )
})

const read = async () => (await (await call('GET', '/api/transparency')).json()) as GetTransparencyResponse
const create = async (body: Record<string, unknown>) => {
  const res = await call('POST', '/api/transparency/entries', { token: OWNER, body })
  expect(res.status, await res.clone().text()).toBe(201)
  return (await res.json()) as LedgerEntry
}
/** ฿350 at ฿3,450,000/BTC = 10,144.93 sats. */
const hosting = { direction: 'expense', category: 'infra', amount: 35_000, currency: 'THB', occurredOn: '2026-11-01', title: 'Domain' }
const donation = { direction: 'income', category: 'donation', amount: 21_000, currency: 'SAT', occurredOn: '2026-11-03', title: 'Gift' }

describe('platform owner', () => {
  it('GET /api/me says who may edit the ledger', async () => {
    expect(((await (await call('GET', '/api/me', { token: OWNER })).json()) as GetMeResponse).isPlatformOwner).toBe(true)
    expect(((await (await call('GET', '/api/me', { token: OTHER })).json()) as GetMeResponse).isPlatformOwner).toBe(false)
  })

  it('refuses writes without a session (401) and from other creators (403)', async () => {
    const created = await create(hosting)
    const attempts = [
      ['POST', '/api/transparency/entries', hosting],
      ['PATCH', `/api/transparency/entries/${created.id}`, { amount: 1 }],
      ['DELETE', `/api/transparency/entries/${created.id}`, undefined],
      ['POST', '/api/transparency/receipts', new Uint8Array([1])],
    ] as const
    for (const [method, path, body] of attempts) {
      const anon = await call(method, path, { body, headers: { 'content-type': 'image/png' } })
      expect([anon.status, ((await anon.json()) as { error: { code: string } }).error.code]).toEqual([401, 'unauthorized'])
      const other = await call(method, path, { token: OTHER, body, headers: { 'content-type': 'image/png' } })
      expect([other.status, ((await other.json()) as { error: { code: string } }).error.code]).toEqual([403, 'forbidden'])
    }
    expect((await read()).entries).toMatchObject([{ id: created.id, amount: 35_000 }])
  })
})

describe('ledger', () => {
  it('lists entries newest first and totals everything in sats', async () => {
    await create(hosting)
    await create(donation)
    await create({ ...hosting, category: 'ai', amount: 5_000, occurredOn: '2026-11-15', title: 'Translation', note: '  Claude API  ' })
    const t = await read()
    expect(t.entries.map((e) => e.occurredOn)).toEqual(['2026-11-15', '2026-11-03', '2026-11-01'])
    expect(t.entries[0]).toMatchObject({ note: 'Claude API', receiptUrl: null, amountSats: 2_500 })
    expect(t.totals).toEqual({ income: 21_000, expense: 10_145 + 2_500, balance: 21_000 - 12_645 })
  })

  it('a negative balance is what the owner paid out of pocket', async () => {
    await create({ ...hosting, amount: 345_000 })
    await create({ ...donation, amount: 40_000 })
    expect((await read()).totals).toEqual({ income: 40_000, expense: 100_000, balance: -60_000 })
  })

  it('applies edits, and keeps the category inside the direction', async () => {
    const e = await create(hosting)
    const res = await call('PATCH', `/api/transparency/entries/${e.id}`, { token: OWNER, body: { amount: 69_000, title: 'Domain + DNS' } })
    expect(await res.json()).toMatchObject({ amount: 69_000, amountSats: 20_000, title: 'Domain + DNS', category: 'infra' })
    expect((await read()).totals.expense).toBe(20_000)

    const flip = await call('PATCH', `/api/transparency/entries/${e.id}`, { token: OWNER, body: { direction: 'income' } })
    expect(flip.status).toBe(422)
    expect(await flip.json()).toMatchObject({ error: { code: 'validation_failed', issues: [{ path: 'category' }] } })
    const both = await call('PATCH', `/api/transparency/entries/${e.id}`, { token: OWNER, body: { direction: 'income', category: 'donation' } })
    expect(both.status).toBe(200)
    expect((await read()).totals).toEqual({ income: 20_000, expense: 0, balance: 20_000 })
  })

  it('hides deleted entries from the list and the totals, and keeps answering 204', async () => {
    const keep = await create(hosting)
    const gone = await create({ ...hosting, amount: 9_900 })
    expect((await call('DELETE', `/api/transparency/entries/${gone.id}`, { token: OWNER })).status).toBe(204)
    expect((await call('DELETE', `/api/transparency/entries/${gone.id}`, { token: OWNER })).status).toBe(204)
    const t = await read()
    expect(t.entries.map((e) => e.id)).toEqual([keep.id])
    expect(t.totals.expense).toBe(10_145)
    expect((await call('PATCH', `/api/transparency/entries/${gone.id}`, { token: OWNER, body: { amount: 1 } })).status).toBe(404)
    expect((await call('DELETE', '/api/transparency/entries/nope', { token: OWNER })).status).toBe(404)
  })

  it('rejects bad input with 422', async () => {
    const bad = [
      { ...hosting, amount: -5 },
      { ...hosting, amount: 0 },
      { ...hosting, amount: 1.5 },
      { ...hosting, currency: 'USD' },
      { ...hosting, category: 'donation' },
      { ...hosting, direction: 'refund' },
      { ...hosting, occurredOn: '2026-02-30' },
      { ...hosting, occurredOn: '1/11/2026' },
      { ...hosting, title: '   ' },
      { ...hosting, receiptUrl: 'https://evil.example/x.png' },
      { ...hosting, receiptUrl: 'http://localhost/media/covers/p1/abc.png' },
      { ...hosting, btcThbRate: 0 },
      { ...hosting, btcThbRate: 3_450_000.5 },
      { ...donation, btcThbRate: 345_000_000 },
      { ...hosting, amount: 1, btcThbRate: 200_000_001 },
    ]
    for (const body of bad) {
      const res = await call('POST', '/api/transparency/entries', { token: OWNER, body })
      expect(res.status, JSON.stringify(body)).toBe(422)
    }
    expect((await read()).entries).toEqual([])
  })
})

describe('THB entries in sats', () => {
  it('converts at the rate of the day paid, rounded half up', async () => {
    expect(await create(hosting)).toMatchObject({ amount: 35_000, currency: 'THB', btcThbRate: 345_000_000, amountSats: 10_145 })
    expect(await create({ ...hosting, amount: 1, occurredOn: '2026-11-15' })).toMatchObject({ btcThbRate: 200_000_000, amountSats: 1 })
    expect(await create({ ...hosting, amount: 3, occurredOn: '2026-11-15' })).toMatchObject({ amountSats: 2 })
    expect(await create(donation)).toMatchObject({ amount: 21_000, btcThbRate: null, amountSats: 21_000 })
  })

  it("keeps the owner's own rate, and needs no rate source for it", async () => {
    closes = null
    expect(await create({ ...hosting, btcThbRate: 350_000_000 })).toMatchObject({ btcThbRate: 350_000_000, amountSats: 10_000 })
  })

  it('answers 502 rate_unavailable when the day has no rate, and stores nothing', async () => {
    for (const body of [{ ...hosting, occurredOn: '2027-06-01' }, hosting]) {
      if (body === hosting) closes = null
      const res = await call('POST', '/api/transparency/entries', { token: OWNER, body })
      expect(res.status).toBe(502)
      expect(await res.json()).toMatchObject({ error: { code: 'rate_unavailable', issues: [{ path: 'btcThbRate' }] } })
    }
    expect((await read()).entries).toEqual([])
  })

  it('refetches when the date changes, keeps the rate when only the amount does', async () => {
    const e = await create({ ...hosting, btcThbRate: 350_000_000 })
    const patch = async (body: Record<string, unknown>) => (await call('PATCH', `/api/transparency/entries/${e.id}`, { token: OWNER, body })).json()
    expect(await patch({ amount: 70_000 })).toMatchObject({ btcThbRate: 350_000_000, amountSats: 20_000 })
    expect(await patch({ occurredOn: '2026-11-15' })).toMatchObject({ btcThbRate: 200_000_000, amountSats: 35_000 })
    expect(await patch({ occurredOn: '2026-11-03', btcThbRate: 140_000_000 })).toMatchObject({ btcThbRate: 140_000_000, amountSats: 50_000 })
    closes = null
    expect(await patch({ title: 'Domain, renewed' })).toMatchObject({ btcThbRate: 140_000_000, amountSats: 50_000 })
    expect(await patch({ currency: 'SAT', amount: 777 })).toMatchObject({ btcThbRate: null, amountSats: 777 })
    const back = await call('PATCH', `/api/transparency/entries/${e.id}`, { token: OWNER, body: { currency: 'THB', amount: 35_000 } })
    expect(back.status).toBe(502)
  })

  it('GET /rates/:date shows the owner the rate before saving', async () => {
    const res = await call('GET', '/api/transparency/rates/2026-11-01', { token: OWNER })
    expect(await res.json()).toEqual({ date: '2026-11-01', btcThbRate: 345_000_000 } satisfies GetBtcThbRateResponse)
    expect((await call('GET', '/api/transparency/rates/2026-11-01', { token: OTHER })).status).toBe(403)
    expect((await call('GET', '/api/transparency/rates/2026-02-30', { token: OWNER })).status).toBe(422)
    expect((await call('GET', '/api/transparency/rates/2027-06-01', { token: OWNER })).status).toBe(502)
  })

  it('uses BTC_THB_RATE_FIXED (dev) instead of the rate source', async () => {
    closes = null
    env.BTC_THB_RATE_FIXED = '3450000'
    expect(await create({ ...hosting, occurredOn: '2026-11-15' })).toMatchObject({ btcThbRate: 345_000_000, amountSats: 10_145 })
  })
})

describe('sprinkle share', () => {
  it('counts monthly shares that reached the platform as income, computed live', async () => {
    const db = getDb(env.DB)
    const sprinkle = (id: string, shareMsat: number, shareStatus: 'paid' | 'pending' | 'failed' | null) => ({
      id,
      amountMsat: 1_000_000,
      projectCount: 2,
      perProjectMsat: 400_000,
      bolt11: 'lnbc',
      paymentHash: id,
      expiresAt: 0,
      shareMsat,
      shareStatus,
    })
    await db.insert(sprinkles).values([sprinkle('a', 100_000, 'paid'), sprinkle('b', 50_500, 'paid'), sprinkle('c', 70_000, 'pending'), sprinkle('d', 70_000, 'failed'), sprinkle('e', 0, null)])
    await create(donation)
    const t = await read()
    expect(t.sprinkleShare).toEqual({ sats: 150, count: 2 })
    expect(t.totals.income).toBe(21_150)
    expect(t.entries).toHaveLength(1)
  })
})

describe('platform projects', () => {
  it("counts paid support to TRANSPARENCY_PROJECTS as income, computed live, in the var's order", async () => {
    const db = getDb(env.DB)
    await db.insert(projects).values([
      { id: 'p1', creatorId: 'owner', slug: 'nampu', title: 'น้ำพุ', status: 'active' },
      { id: 'p2', creatorId: 'owner', slug: 'docs', title: 'Docs', status: 'active' },
      { id: 'p3', creatorId: 'other', slug: 'elsewhere', title: 'Not ours', status: 'active' },
    ])
    const invoice = (id: string, projectId: string, amountMsat: number, status: 'paid' | 'pending' | 'expired') => ({
      id,
      projectId,
      amountMsat,
      status,
      bolt11: 'lnbc',
      paymentHash: id,
      confirm: { method: 'lud21' as const, verifyUrl: 'https://example.com/verify' },
      expiresAt: 0,
    })
    await db.insert(invoices).values([
      invoice('a', 'p1', 21_000, 'paid'),
      invoice('b', 'p1', 1_500, 'paid'),
      invoice('c', 'p1', 50_000, 'pending'),
      invoice('d', 'p1', 50_000, 'expired'),
      invoice('e', 'p3', 99_000, 'paid'),
    ])
    expect((await read()).projects).toEqual([])

    Object.assign(env, { TRANSPARENCY_PROJECTS: ' docs, missing ,nampu' })
    await create(donation)
    const t = await read()
    expect(t.projects).toEqual([
      { slug: 'docs', title: 'Docs', sats: 0, supporters: 0 },
      { slug: 'nampu', title: 'น้ำพุ', sats: 22, supporters: 2 },
    ])
    expect(t.totals).toEqual({ income: 21_022, expense: 0, balance: 21_022 })
    expect(t.entries).toHaveLength(1)
  })
})

describe('receipts', () => {
  it('stores an image in R2 that an entry can point at and /media serves', async () => {
    const png = new Uint8Array([137, 80, 78, 71])
    const up = await call('POST', '/api/transparency/receipts', { token: OWNER, body: png, headers: { 'content-type': 'image/png', 'content-length': '4' } })
    expect(up.status).toBe(201)
    const { url } = (await up.json()) as UploadReceiptResponse
    expect(url).toMatch(/^http:\/\/localhost\/media\/receipts\/[\w-]+\.png$/)

    const e = await create({ ...hosting, receiptUrl: url })
    expect(e.receiptUrl).toBe(url)
    const media = await call('GET', new URL(url).pathname)
    expect(media.status).toBe(200)
    expect(new Uint8Array(await media.arrayBuffer())).toEqual(png)

    const cleared = await call('PATCH', `/api/transparency/entries/${e.id}`, { token: OWNER, body: { receiptUrl: null } })
    expect(await cleared.json()).toMatchObject({ receiptUrl: null })
  })

  it('takes the same image types and size as a cover', async () => {
    const svg = await call('POST', '/api/transparency/receipts', { token: OWNER, body: new Uint8Array([60]), headers: { 'content-type': 'image/svg+xml', 'content-length': '1' } })
    expect(svg.status).toBe(415)
    const huge = await call('POST', '/api/transparency/receipts', { token: OWNER, body: new Uint8Array([1]), headers: { 'content-type': 'image/png', 'content-length': String(6 * 1024 * 1024) } })
    expect(huge.status).toBe(413)
  })
})

describe('caching', () => {
  it('lets anonymous reads be cached briefly, never an owner refetch', async () => {
    expect((await call('GET', '/api/transparency')).headers.get('cache-control')).toBe('public, max-age=15')
    const owner = await call('GET', '/api/transparency', { token: OWNER })
    expect(owner.headers.get('cache-control')).toBe('private, no-store')
    expect(owner.headers.get('vary')).toBe('authorization')
  })
})
