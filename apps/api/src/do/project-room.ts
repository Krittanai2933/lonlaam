import { DurableObject } from 'cloudflare:workers'
import type { WsInvoiceMessage, WsPaymentMessage, WsRewardsMessage, WsServerMessage } from '@nampu/types'
import { WS_PING, WS_PONG } from '@nampu/types'
import { and, eq, exists, sql } from 'drizzle-orm'
import { getDb, lnurlOptions } from '../context'
import { invoices, projects } from '../db/schema'
import { type Confirm, checkPayment } from '../lightning/lnurl'
import { checkZaps } from '../lightning/zap'
import { rewardClaims, toPublicRewards } from '../lib/rewards'
import { hexToBytes, msatToSats, sha256Hex } from '../lib/util'
import { toSupporter } from '../serialize'
import { migratePending } from './pending'

/**
 * One instance per project (idFromName(projectId)).
 *
 * - Fans out real-time events to viewers via the WebSocket Hibernation API, so idle
 *   connections cost nothing while the object is evicted from memory.
 * - Tracks that project's pending invoices in its own SQLite storage and checks them from an
 *   alarm until each settles or expires: LUD-21 invoices by asking the creator's wallet, zap
 *   invoices by one relay query covering all of them. When nothing is pending, no alarm is set
 *   and the object can hibernate.
 */

export interface TrackInvoiceInput {
  id: string
  projectId: string
  confirm: Confirm
  bolt11: string
  paymentHash: string
  amountMsat: number
  createdAt: number
  expiresAt: number
}

export type TrackInvoiceResult = { ok: true } | { ok: false; reason: 'too_many_pending' }

/** Cap on concurrently pending invoices per project (bounds polling cost and abuse). */
export const MAX_PENDING = 50
/**
 * LUD-21 verify calls per alarm run. Zap invoices add one relay socket per relay, however many
 * are due, so a run stays well under the 50-subrequest limit per invocation.
 */
const MAX_POLLS_PER_ALARM = 25
/** Keep checking a bit past expiry in case the payment raced the deadline. */
const EXPIRY_GRACE_MS = 30_000
const MAX_SOCKETS = 1000

/** Poll fast while the payer is likely looking at the QR code, then back off. */
function pollInterval(ageMs: number): number {
  if (ageMs < 2 * 60_000) return 3_000
  if (ageMs < 10 * 60_000) return 10_000
  if (ageMs < 30 * 60_000) return 30_000
  return 60_000
}

interface PendingRow extends Record<string, SqlStorageValue> {
  id: string
  project_id: string
  /** JSON-encoded Confirm. */
  confirm: string
  payment_hash: string
  amount_msat: number
  created_at: number
  expires_at: number
  next_check_at: number
  failures: number
  /** Empty for rows tracked before it was stored; only zap invoices need it. */
  bolt11: string
}

interface Tracked<M extends Confirm['method']> {
  row: PendingRow
  confirm: Confirm<M>
}

/** What one alarm run learned about an invoice. */
type Verdict = { status: 'paid'; preimage: string | null } | { status: 'unpaid' } | { status: 'unknown' }

export class ProjectRoom extends DurableObject<Env> {
  private readonly sql: SqlStorage

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    ctx.storage.transactionSync(() => migratePending((query) => this.sql.exec(query)))
    // Answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(WS_PING, WS_PONG))
  }

  // ─── RPC ────────────────────────────────────────────────────────────────────

  async trackInvoice(inv: TrackInvoiceInput): Promise<TrackInvoiceResult> {
    const count = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM pending').one().n
    if (count >= MAX_PENDING) return { ok: false, reason: 'too_many_pending' }
    const nextCheckAt = Date.now() + pollInterval(0)
    this.sql.exec(
      `INSERT OR IGNORE INTO pending (id, project_id, confirm, bolt11, payment_hash, amount_msat, created_at, expires_at, next_check_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      inv.id, inv.projectId, JSON.stringify(inv.confirm), inv.bolt11, inv.paymentHash, inv.amountMsat, inv.createdAt, inv.expiresAt, nextCheckAt,
    )
    await this.scheduleAt(nextCheckAt)
    return { ok: true }
  }

  /** Called once an invoice with a reward is stored or released; trackInvoice runs before the insert. */
  async rewardsChanged(projectId: string): Promise<void> {
    await this.broadcastRewards(projectId)
  }

  // ─── WebSocket ──────────────────────────────────────────────────────────────

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('expected websocket', { status: 426 })
    }
    if (this.ctx.getWebSockets().length >= MAX_SOCKETS) {
      return new Response('too many connections', { status: 503 })
    }
    const projectId = request.headers.get('x-project-id') ?? ''
    const invoiceId = new URL(request.url).searchParams.get('invoice')

    const { 0: client, 1: server } = new WebSocketPair()
    const tags = ['all']
    if (invoiceId && /^[0-9a-z]{1,40}$/.test(invoiceId)) tags.push(`inv:${invoiceId}`)
    this.ctx.acceptWebSocket(server, tags)
    server.send(JSON.stringify({ type: 'hello', projectId, serverTime: Date.now() } satisfies WsServerMessage))
    return new Response(null, { status: 101, webSocket: client })
  }

  override async webSocketMessage(_ws: WebSocket, _message: string | ArrayBuffer): Promise<void> {
    // Clients have nothing to say beyond "ping", which the auto-response handles.
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code === 1005 ? 1000 : code, reason)
    } catch {
      // already closed
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, 'error')
    } catch {
      // already closed
    }
  }

  private async broadcastRewards(projectId: string): Promise<void> {
    if (!this.ctx.getWebSockets().length) return
    const db = getDb(this.env.DB)
    const [project, claims] = await Promise.all([
      db.query.projects.findFirst({ columns: { rewards: true }, where: eq(projects.id, projectId) }),
      rewardClaims(db, [projectId]),
    ])
    if (!project) return
    const rewards = toPublicRewards(project.rewards, claims.get(projectId)).map(({ id, claimed, backers }) => ({ id, claimed, backers }))
    this.send('all', { type: 'rewards', rewards } satisfies WsRewardsMessage)
  }

  private send(tag: string, msg: WsServerMessage): void {
    const data = JSON.stringify(msg)
    for (const ws of this.ctx.getWebSockets(tag)) {
      try {
        ws.send(data)
      } catch {
        // socket is closing; the runtime will clean it up
      }
    }
  }

  // ─── Payment polling ────────────────────────────────────────────────────────

  override async alarm(): Promise<void> {
    const now = Date.now()
    const lud21: Tracked<'lud21'>[] = []
    const zaps: Tracked<'zap'>[] = []
    for (const row of this.sql.exec<PendingRow>('SELECT * FROM pending WHERE next_check_at <= ? ORDER BY next_check_at', now + 500)) {
      const confirm = JSON.parse(row.confirm) as Confirm
      if (confirm.method === 'zap') zaps.push({ row, confirm })
      else if (lud21.length < MAX_POLLS_PER_ALARM) lud21.push({ row, confirm })
    }
    // Checks are independent; one bad wallet or relay must not block the others.
    await Promise.allSettled([...lud21.map((t) => this.checkLud21(t, now)), this.checkZaps(zaps, now)])
    await this.scheduleNext()
  }

  private async checkLud21({ row, confirm }: Tracked<'lud21'>, now: number): Promise<void> {
    let verdict: Verdict = { status: 'unknown' }
    try {
      const res = await checkPayment(confirm, { bolt11: row.bolt11, createdAt: row.created_at }, lnurlOptions(this.env))
      if (!res.settled) verdict = { status: 'unpaid' }
      else if (res.preimage && !(await preimageMatches(res.preimage, row.payment_hash))) {
        console.warn('verify: preimage does not match payment hash', { invoice: row.id })
        verdict = { status: 'unpaid' }
      } else verdict = { status: 'paid', preimage: res.preimage }
    } catch (e) {
      console.warn('verify failed', { invoice: row.id, error: e instanceof Error ? e.message : String(e) })
    }
    await this.advance(row, verdict, now)
  }

  /** One relay query for every due zap invoice; receipts are validated against each invoice. */
  private async checkZaps(tracked: Tracked<'zap'>[], now: number): Promise<void> {
    if (!tracked.length) return
    const zap = lnurlOptions(this.env).zap
    let paid = new Map<string, string | null>()
    let reachable = false
    if (!zap) console.error('zap: ZAP_SIGNER_KEY is not set; cannot check zap invoices', { invoices: tracked.length })
    else {
      try {
        const pending = tracked.map(({ row, confirm }) => ({ ...confirm, bolt11: row.bolt11, since: Math.floor(row.created_at / 1000), row }))
        const result = await checkZaps(pending, zap.signer.pubkey)
        paid = new Map(result.paid.map((p) => [p.zap.row.id, p.receipt.preimage]))
        reachable = result.reachable
      } catch (e) {
        console.warn('zap: check failed', { error: e instanceof Error ? e.message : String(e) })
      }
    }
    await Promise.allSettled(
      tracked.map(({ row }) =>
        this.advance(row, paid.has(row.id) ? { status: 'paid', preimage: paid.get(row.id)! } : reachable ? { status: 'unpaid' } : { status: 'unknown' }, now),
      ),
    )
  }

  private async advance(row: PendingRow, verdict: Verdict, now: number): Promise<void> {
    if (verdict.status === 'paid') return this.settle(row, verdict.preimage, now)
    if (now >= row.expires_at + EXPIRY_GRACE_MS) return this.expire(row)

    // Back off harder while the creator's wallet (or every relay) keeps failing.
    const backoff = Math.min(2 ** row.failures, 8)
    const next = Math.min(now + pollInterval(now - row.created_at) * backoff, row.expires_at + EXPIRY_GRACE_MS)
    const failures = verdict.status === 'unknown' ? row.failures + 1 : row.failures
    this.sql.exec('UPDATE pending SET next_check_at = ?, failures = ? WHERE id = ?', Math.max(next, now + 1000), failures, row.id)
  }

  private async settle(row: PendingRow, preimage: string | null, now: number): Promise<void> {
    const db = getDb(this.env.DB)
    const stillPending = and(eq(invoices.id, row.id), eq(invoices.status, 'pending'))
    // One D1 batch = one transaction. The project update is conditional on the invoice
    // still being pending, so a retried alarm can never double-count a payment.
    const [projectRows, invoiceRows] = await db.batch([
      db
        .update(projects)
        .set({
          raisedMsat: sql`${projects.raisedMsat} + ${row.amount_msat}`,
          supporterCount: sql`${projects.supporterCount} + 1`,
        })
        .where(and(eq(projects.id, row.project_id), exists(db.select({ one: sql`1` }).from(invoices).where(stillPending))))
        .returning({ raisedMsat: projects.raisedMsat, supporterCount: projects.supporterCount }),
      db
        .update(invoices)
        .set({ status: 'paid', paidAt: now, preimage })
        .where(stillPending)
        .returning({
          id: invoices.id,
          supporterName: invoices.supporterName,
          supporterPubkey: invoices.supporterPubkey,
          comment: invoices.comment,
          amountMsat: invoices.amountMsat,
          paidAt: invoices.paidAt,
          rewardId: invoices.rewardId,
          rewardTitle: invoices.rewardTitle,
        }),
    ])
    this.sql.exec('DELETE FROM pending WHERE id = ?', row.id)

    const stats = projectRows[0]
    const inv = invoiceRows[0]
    if (!stats || !inv) return // already handled elsewhere
    this.send('all', {
      type: 'payment',
      supporter: toSupporter(inv),
      stats: { raisedSats: msatToSats(stats.raisedMsat), supporterCount: stats.supporterCount },
    } satisfies WsPaymentMessage)
    this.send(`inv:${row.id}`, { type: 'invoice', invoiceId: row.id, status: 'paid' } satisfies WsInvoiceMessage)
    if (inv.rewardId) await this.broadcastRewards(row.project_id)
  }

  private async expire(row: PendingRow): Promise<void> {
    const db = getDb(this.env.DB)
    const [expired] = await db
      .update(invoices)
      .set({ status: 'expired' })
      .where(and(eq(invoices.id, row.id), eq(invoices.status, 'pending')))
      .returning({ rewardId: invoices.rewardId })
    this.sql.exec('DELETE FROM pending WHERE id = ?', row.id)
    // Feeds the alert for a wallet that stopped publishing receipts where we look.
    if (expired && (JSON.parse(row.confirm) as Confirm).method === 'zap') console.warn('zap: invoice expired without a receipt', { invoice: row.id })
    this.send(`inv:${row.id}`, { type: 'invoice', invoiceId: row.id, status: 'expired' } satisfies WsInvoiceMessage)
    if (expired?.rewardId) await this.broadcastRewards(row.project_id)
  }

  private async scheduleNext(): Promise<void> {
    const next = this.sql.exec<{ t: number | null }>('SELECT MIN(next_check_at) AS t FROM pending').one().t
    if (next === null) await this.ctx.storage.deleteAlarm()
    else await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 1000))
  }

  private async scheduleAt(t: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm()
    if (current === null || current > t) await this.ctx.storage.setAlarm(t)
  }
}

async function preimageMatches(preimageHex: string, paymentHash: string): Promise<boolean> {
  const bytes = hexToBytes(preimageHex)
  if (!bytes || bytes.length !== 32) return false
  return (await sha256Hex(bytes)) === paymentHash
}
