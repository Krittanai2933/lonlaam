import type {
  CreateLedgerEntryResponse,
  GetBtcThbRateResponse,
  GetTransparencyResponse,
  LedgerCategory,
  LedgerDirection,
  LedgerCurrency,
  LedgerEntry,
  LedgerMoney,
  LedgerTotals,
  TransparencyProject,
  UpdateLedgerEntryResponse,
  UploadReceiptResponse,
} from '@nampu/types'
import { LEDGER_CURRENCIES, LEDGER_DIRECTIONS, LIMITS, isLedgerCategory, thbToSats } from '@nampu/types'
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import type { Context } from 'hono'
import { every } from 'hono/combine'
import * as v from 'valibot'
import { type AppEnv, mediaBase } from '../context'
import { type LedgerEntryRow, invoices, ledgerEntries, projects, sprinkles } from '../db/schema'
import { btcThbRateOn } from '../lib/btc-thb'
import { ApiError, notFound } from '../lib/errors'
import { putImage } from '../lib/media'
import { writeLimit } from '../lib/ratelimit'
import { msatToSats, newId } from '../lib/util'
import { json, titleSchema } from '../lib/validate'
import { requireCreator, requirePlatformOwner } from '../middleware'
import { coverUrl } from '../serialize'

const occurredOnSchema = v.pipe(
  v.string(),
  v.regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD'),
  v.check((d) => !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().startsWith(d), 'not a calendar date'),
)

const fields = {
  direction: v.picklist(LEDGER_DIRECTIONS),
  category: v.string(),
  amount: v.pipe(v.number(), v.safeInteger(), v.minValue(LIMITS.ledger.amount.min), v.maxValue(LIMITS.ledger.amount.max)),
  currency: v.picklist(LEDGER_CURRENCIES),
  btcThbRate: v.pipe(v.number(), v.safeInteger(), v.minValue(LIMITS.ledger.btcThbRate.min), v.maxValue(LIMITS.ledger.btcThbRate.max)),
  occurredOn: occurredOnSchema,
  title: titleSchema,
  note: v.pipe(v.string(), v.trim(), v.maxLength(LIMITS.ledger.note.max)),
  receiptUrl: v.nullable(v.pipe(v.string(), v.maxLength(500))),
}

const createBody = v.object({
  ...fields,
  btcThbRate: v.optional(fields.btcThbRate),
  note: v.optional(fields.note, ''),
  receiptUrl: v.optional(fields.receiptUrl, null),
})
const updateBody = v.partial(v.object(fields))

// The host is ignored: only the R2 key is stored, and it is served from the current media base.
const RECEIPT_KEY = /\/(receipts\/[\w-]+\.(?:jpg|png|webp|gif))$/

function receiptKey(url: string | null) {
  if (url === null) return null
  const m = RECEIPT_KEY.exec(url)
  if (!m) throw new ApiError(422, 'validation_failed', 'receipt must be uploaded first', [{ path: 'receiptUrl', message: 'must come from POST /api/transparency/receipts' }])
  return m[1]!
}

function checkCategory(direction: LedgerDirection, category: string): LedgerCategory {
  if (!isLedgerCategory(direction, category)) {
    throw new ApiError(422, 'validation_failed', `category is not a ${direction} category`, [{ path: 'category', message: `not a ${direction} category` }])
  }
  return category
}

const invalid = (path: string, message: string) => new ApiError(422, 'validation_failed', message, [{ path, message }])

/**
 * The stored money columns for an entry. A THB entry takes the owner's `rate` if given, else
 * `keptRate` (the entry's rate while its day is unchanged), else the rate fetched for `occurredOn`.
 */
async function money(
  env: Env,
  occurredOn: string,
  { currency, amount, rate, keptRate }: { currency: LedgerCurrency; amount: number; rate: number | undefined; keptRate: number | null },
): Promise<LedgerMoney & { amountSats: number }> {
  if (currency === 'SAT') {
    if (rate !== undefined) throw invalid('btcThbRate', 'only THB entries have a rate')
    return { currency, amount, btcThbRate: null, amountSats: amount }
  }
  const btcThbRate = rate ?? keptRate ?? (await btcThbRateOn(env, occurredOn))
  const amountSats = thbToSats(amount, btcThbRate)
  if (amountSats < 1) throw invalid('amount', 'less than 1 sat at this rate')
  if (amountSats > LIMITS.ledger.sats.max) throw invalid('amount', 'more than 10,000 BTC at this rate')
  return { currency, amount, btcThbRate, amountSats }
}

const toEntry = (r: LedgerEntryRow, media: string) =>
  ({
    id: r.id,
    direction: r.direction,
    category: r.category,
    amount: r.amount,
    currency: r.currency,
    btcThbRate: r.btcThbRate,
    amountSats: r.amountSats,
    occurredOn: r.occurredOn,
    title: r.title,
    note: r.note,
    receiptUrl: coverUrl(media, r.receiptKey),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  }) as LedgerEntry

function ledgerTotals(entries: Pick<LedgerEntry, 'direction' | 'amountSats'>[], automaticIncomeSats: number): LedgerTotals {
  const sum = { income: automaticIncomeSats, expense: 0 }
  for (const e of entries) sum[e.direction] += e.amountSats
  return { ...sum, balance: sum.income - sum.expense }
}

/** TRANSPARENCY_PROJECTS: comma-separated slugs of projects whose paid support is platform income. */
async function platformProjects(c: Context<AppEnv>): Promise<TransparencyProject[]> {
  const slugs = c.env.TRANSPARENCY_PROJECTS.split(',').map((s) => s.trim()).filter(Boolean)
  if (slugs.length === 0) return []
  const rows = await c.var.db
    .select({
      slug: projects.slug,
      title: projects.title,
      msat: sql<number>`COALESCE(SUM(${invoices.amountMsat}), 0)`,
      supporters: sql<number>`COUNT(${invoices.id})`,
    })
    .from(projects)
    .leftJoin(invoices, and(eq(invoices.projectId, projects.id), eq(invoices.status, 'paid')))
    .where(inArray(projects.slug, slugs))
    .groupBy(projects.id)
  return slugs.flatMap((slug) => {
    const r = rows.find((row) => row.slug === slug)
    return r ? [{ slug, title: r.title, sats: msatToSats(r.msat), supporters: r.supporters }] : []
  })
}

async function visibleEntry(c: Context<AppEnv>) {
  const row = await c.var.db.query.ledgerEntries.findFirst({
    where: and(eq(ledgerEntries.id, c.req.param('id') ?? ''), isNull(ledgerEntries.deletedAt)),
  })
  if (!row) throw notFound('entry')
  return row
}

const ownerOnly = every(requireCreator, requirePlatformOwner)
const ownerWrite = every(ownerOnly, writeLimit)

export const transparencyRoutes = new Hono<AppEnv>()
  .get('/', async (c) => {
    const [rows, [share], platform] = await Promise.all([
      c.var.db.select().from(ledgerEntries).where(isNull(ledgerEntries.deletedAt)).orderBy(desc(ledgerEntries.occurredOn), desc(ledgerEntries.createdAt)),
      c.var.db
        .select({ msat: sql<number>`COALESCE(SUM(${sprinkles.shareMsat}), 0)`, count: sql<number>`COUNT(*)` })
        .from(sprinkles)
        .where(eq(sprinkles.shareStatus, 'paid')),
      platformProjects(c),
    ])
    const media = mediaBase(c.env, c.req.url)
    const entries = rows.map((r) => toEntry(r, media))
    const sprinkleShare = { sats: msatToSats(share!.msat), count: share!.count }
    // Owners refetch right after editing, so only anonymous reads are cacheable.
    c.header('cache-control', c.req.header('authorization') ? 'private, no-store' : 'public, max-age=15')
    c.header('vary', 'authorization')
    const automatic = platform.reduce((sum, p) => sum + p.sats, sprinkleShare.sats)
    return c.json({ entries, sprinkleShare, projects: platform, totals: ledgerTotals(entries, automatic) } satisfies GetTransparencyResponse)
  })

  .get('/rates/:date', ownerOnly, async (c) => {
    const date = c.req.param('date')
    if (!v.is(occurredOnSchema, date)) throw invalid('date', 'expected a YYYY-MM-DD calendar date')
    return c.json({ date, btcThbRate: await btcThbRateOn(c.env, date) } satisfies GetBtcThbRateResponse)
  })

  .post('/entries', ownerWrite, json(createBody), async (c) => {
    const body = c.req.valid('json')
    const category = checkCategory(body.direction, body.category)
    const stored = await money(c.env, body.occurredOn, { currency: body.currency, amount: body.amount, rate: body.btcThbRate, keptRate: null })
    const now = Date.now()
    const [row] = await c.var.db
      .insert(ledgerEntries)
      .values({
        id: newId(),
        direction: body.direction,
        category,
        ...stored,
        occurredOn: body.occurredOn,
        title: body.title,
        note: body.note,
        receiptKey: receiptKey(body.receiptUrl),
        createdAt: now,
        updatedAt: now,
      })
      .returning()
    return c.json(toEntry(row!, mediaBase(c.env, c.req.url)) satisfies CreateLedgerEntryResponse, 201)
  })

  .patch('/entries/:id', ownerWrite, json(updateBody), async (c) => {
    const { receiptUrl, btcThbRate, ...body } = c.req.valid('json')
    const current = await visibleEntry(c)
    const direction = body.direction ?? current.direction
    const category = checkCategory(direction, body.category ?? current.category)
    const occurredOn = body.occurredOn ?? current.occurredOn
    const currency = body.currency ?? current.currency
    const stored = await money(c.env, occurredOn, {
      currency,
      amount: body.amount ?? current.amount,
      rate: btcThbRate,
      keptRate: currency === current.currency && occurredOn === current.occurredOn ? current.btcThbRate : null,
    })
    const [row] = await c.var.db
      .update(ledgerEntries)
      .set({
        ...body,
        ...stored,
        category,
        ...(receiptUrl !== undefined && { receiptKey: receiptKey(receiptUrl) }),
        updatedAt: Date.now(),
      })
      .where(eq(ledgerEntries.id, current.id))
      .returning()
    return c.json(toEntry(row!, mediaBase(c.env, c.req.url)) satisfies UpdateLedgerEntryResponse)
  })

  .delete('/entries/:id', ownerWrite, async (c) => {
    const row = await c.var.db.query.ledgerEntries.findFirst({ columns: { deletedAt: true }, where: eq(ledgerEntries.id, c.req.param('id')) })
    if (!row) throw notFound('entry')
    if (row.deletedAt === null) {
      const now = Date.now()
      await c.var.db.update(ledgerEntries).set({ deletedAt: now, updatedAt: now }).where(eq(ledgerEntries.id, c.req.param('id')))
    }
    return c.body(null, 204)
  })

  .post('/receipts', ownerWrite, async (c) => {
    const key = await putImage(c, 'receipts')
    return c.json({ url: coverUrl(mediaBase(c.env, c.req.url), key)! } satisfies UploadReceiptResponse, 201)
  })
