/**
 * Payment confirmation through NIP-57 zap receipts, for Lightning Address wallets without
 * LUD-21 `verify` (Wallet of Satoshi).
 *
 * The platform signs a kind-9734 zap request and passes it to the creator's LNURL callback;
 * the wallet issues an invoice whose description hash is sha256 of that request, and once paid
 * it publishes a kind-9735 receipt signed with its advertised `nostrPubkey`. Trust is the same
 * as LUD-21: we believe the wallet provider's signature. Receipts are found by briefly querying
 * relays (one socket and one REQ per relay for any number of invoices), never by holding a
 * subscription open.
 */
import { finalizeEvent, getEventHash, getPublicKey, verifyEvent, type Event } from 'nostr-tools/pure'
import { encodeLnurl } from '../lib/bech32'
import { hexToBytes, sha256Hex } from '../lib/util'
import { type DecodedBolt11, decodeBolt11 } from './bolt11'

export const ZAP_REQUEST_KIND = 9734
export const ZAP_RECEIPT_KIND = 9735

const WALLET_OF_SATOSHI = 'be1d89794bf92de5dd64c1e60f6a2c70c140abac9932418fee30c5c637fe9479'

/**
 * Relays each wallet provider (by its `nostrPubkey`) publishes receipts to and a Worker can reach.
 * Wallet of Satoshi's receipts for a real payment (2026-12-02) were on all of these.
 */
const PROVIDER_RELAYS: Readonly<Record<string, readonly string[]>> = {
  [WALLET_OF_SATOSHI]: ['wss://nos.lol', 'wss://relay.primal.net', 'wss://relay.snort.social'],
}

/**
 * Relays that answer a Worker's WebSocket with Cloudflare's 403 block page (seen from the edge,
 * with or without a User-Agent). Invoices issued before this list still name them.
 */
const UNREACHABLE_FROM_WORKERS: ReadonlySet<string> = new Set(['wss://nostr.wine', 'wss://relay.damus.io'])

/** Receipt `created_at` is the wallet's clock, not ours. */
const CLOCK_SKEW_SECS = 300

/** Where to look for a wallet's receipts: its provider's relays, then the ones we asked for. */
export function receiptRelays(walletPubkey: string, requested: readonly string[]): string[] {
  return [...new Set([...(PROVIDER_RELAYS[walletPubkey] ?? []), ...requested])].filter((r) => !UNREACHABLE_FROM_WORKERS.has(r))
}

export interface ZapSigner {
  readonly secret: Uint8Array
  readonly pubkey: string
}

/** Parses the `ZAP_SIGNER_KEY` secret (32-byte hex). */
export function parseZapSignerKey(hex: string | undefined): ZapSigner {
  const secret = hexToBytes(hex?.trim() ?? '')
  if (!secret || secret.length !== 32) throw new Error('ZAP_SIGNER_KEY must be 32 bytes of hex')
  return { secret, pubkey: getPublicKey(secret) }
}

export interface ZapRequest {
  id: string
  /** The exact string passed as the callback's `nostr` parameter; the invoice commits to its sha256. */
  json: string
  /** Unix seconds. */
  createdAt: number
}

export function buildZapRequest(
  signer: ZapSigner,
  { amountMsat, relays, payUrl, content = '', now = Date.now() }: { amountMsat: number; relays: readonly string[]; payUrl: string; content?: string; now?: number },
): ZapRequest {
  const event = finalizeEvent(
    {
      kind: ZAP_REQUEST_KIND,
      created_at: Math.floor(now / 1000),
      content,
      tags: [['p', signer.pubkey], ['amount', String(amountMsat)], ['relays', ...relays], ['lnurl', encodeLnurl(payUrl)]],
    },
    signer.secret,
  )
  return { id: event.id, json: JSON.stringify(event), createdAt: event.created_at }
}

export type ZapInvoiceCheck = 'ok' | 'no_description_hash' | 'description_hash_mismatch'

/** The wallet's invoice must commit to our zap request, or its receipt can't be tied to it. */
export async function checkZapInvoice(invoice: DecodedBolt11, request: ZapRequest): Promise<ZapInvoiceCheck> {
  if (!invoice.descriptionHash) return 'no_description_hash'
  return invoice.descriptionHash === (await sha256Hex(request.json)) ? 'ok' : 'description_hash_mismatch'
}

/** An issued invoice awaiting its receipt. Field names match the `zap` arm of `Confirm`. */
export interface PendingZap {
  walletPubkey: string
  zapRequestId: string
  relays: readonly string[]
  bolt11: string
  /** Unix seconds; the zap request's `created_at`. */
  since: number
}

export type ZapReceiptRejection =
  | 'not_a_receipt'
  | 'bad_signature'
  | 'wrong_author'
  | 'bolt11_mismatch'
  | 'description_mismatch'
  | 'preimage_mismatch'

export type ZapReceiptVerdict =
  | { status: 'valid'; receiptId: string; preimage: string | null; paidAt: number }
  | { status: 'invalid'; reason: ZapReceiptRejection }

export type ZapPaid = Extract<ZapReceiptVerdict, { status: 'valid' }>

const invalid = (reason: ZapReceiptRejection): ZapReceiptVerdict => ({ status: 'invalid', reason })
const tagValue = (e: Event, name: string) => e.tags.find((t) => t[0] === name)?.[1]

/** Checks one relay event against one pending invoice. Relay data is untrusted. */
export async function validateZapReceipt(
  event: unknown,
  zap: Pick<PendingZap, 'walletPubkey' | 'zapRequestId' | 'bolt11'>,
): Promise<ZapReceiptVerdict> {
  if (!isEvent(event) || event.kind !== ZAP_RECEIPT_KIND) return invalid('not_a_receipt')
  if (!safeVerify(event)) return invalid('bad_signature')
  if (event.pubkey !== zap.walletPubkey) return invalid('wrong_author')
  if (tagValue(event, 'bolt11')?.toLowerCase() !== zap.bolt11.toLowerCase()) return invalid('bolt11_mismatch')
  if (describedRequestId(tagValue(event, 'description')) !== zap.zapRequestId) return invalid('description_mismatch')
  const preimage = tagValue(event, 'preimage')?.toLowerCase() ?? null
  if (preimage !== null) {
    const bytes = hexToBytes(preimage)
    if (!bytes || bytes.length !== 32 || (await sha256Hex(bytes)) !== decodeBolt11(zap.bolt11).paymentHash) return invalid('preimage_mismatch')
  }
  return { status: 'valid', receiptId: event.id, preimage, paidAt: event.created_at }
}

export interface ReceiptMatches<T> {
  /** At most one entry per invoice, however many receipts or relays carried it. */
  paid: Array<{ zap: T; receipt: ZapPaid }>
  /** Events that named one of our invoices but failed validation (forged, or from the wrong wallet). */
  rejected: Array<{ zap: T; eventId: string | null; reason: ZapReceiptRejection }>
}

export async function matchReceipts<T extends Pick<PendingZap, 'walletPubkey' | 'zapRequestId' | 'bolt11'>>(
  events: readonly unknown[],
  pending: readonly T[],
): Promise<ReceiptMatches<T>> {
  const byBolt11 = new Map(pending.map((z) => [z.bolt11.toLowerCase(), z]))
  const settled = new Set<T>()
  const out: ReceiptMatches<T> = { paid: [], rejected: [] }
  for (const event of events) {
    const bolt11 = isEvent(event) ? tagValue(event, 'bolt11')?.toLowerCase() : undefined
    const zap = bolt11 && byBolt11.get(bolt11)
    if (!zap || settled.has(zap)) continue
    const verdict = await validateZapReceipt(event, zap)
    if (verdict.status === 'valid') {
      settled.add(zap)
      out.paid.push({ zap, receipt: verdict })
    } else {
      out.rejected.push({ zap, eventId: (event as Event).id ?? null, reason: verdict.reason })
    }
  }
  return out
}

function isEvent(e: unknown): e is Event {
  if (typeof e !== 'object' || e === null) return false
  const o = e as Record<string, unknown>
  return (
    typeof o.id === 'string' &&
    typeof o.pubkey === 'string' &&
    typeof o.sig === 'string' &&
    typeof o.content === 'string' &&
    Number.isSafeInteger(o.kind) &&
    Number.isSafeInteger(o.created_at) &&
    Array.isArray(o.tags) &&
    o.tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === 'string'))
  )
}

function safeVerify(e: Event): boolean {
  const { id, pubkey, created_at, kind, tags, content, sig } = e
  try {
    return verifyEvent({ id, pubkey, created_at, kind, tags, content, sig })
  } catch {
    return false
  }
}

/** The id of the zap request in a receipt's `description` tag, recomputed rather than read. */
function describedRequestId(description: string | undefined): string | null {
  if (description === undefined) return null
  try {
    const parsed: unknown = JSON.parse(description)
    if (!isEvent(parsed) || parsed.kind !== ZAP_REQUEST_KIND) return null
    const id = getEventHash(parsed)
    return id === parsed.id ? id : null
  } catch {
    return null
  }
}

// ─── Relay query ──────────────────────────────────────────────────────────────

export type RelaySocket = Pick<WebSocket, 'send' | 'close' | 'addEventListener'>

/** Opens a socket that is ready to send. */
export type OpenRelay = (url: string, timeoutMs: number) => Promise<RelaySocket>

/** Workers open outbound WebSockets with an Upgrade fetch (http(s) scheme). One subrequest. */
const RELAY_USER_AGENT = 'Lonlaam/1.0 (+https://lonlaam.com)'

export const openWorkerRelay: OpenRelay = async (url, timeoutMs) => {
  // Workers send no User-Agent by default; some relays refuse sockets without one.
  const res = await fetch(url.replace(/^ws/, 'http'), {
    headers: { upgrade: 'websocket', 'user-agent': RELAY_USER_AGENT },
    signal: AbortSignal.timeout(timeoutMs),
  })
  const ws = res.webSocket
  if (!ws) throw new Error(`relay refused WebSocket (HTTP ${res.status})`)
  ws.accept()
  return ws
}

export type RelayOutcome = { relay: string } & (
  | { status: 'eose'; events: number }
  | { status: 'timeout'; events: number }
  | { status: 'error'; message: string }
)

export interface ReceiptQuery {
  /** Raw relay events, deduplicated by id; validate with `matchReceipts`. */
  events: unknown[]
  relays: RelayOutcome[]
}

interface RelayFilter {
  kinds: number[]
  authors: string[]
  '#p': string[]
  since: number
}

/**
 * Asks every relay any pending invoice listed for receipts, once: one socket and one REQ per
 * relay covering all its invoices, closed at EOSE or after `timeoutMs`.
 */
export async function queryReceipts(
  pending: readonly Pick<PendingZap, 'walletPubkey' | 'relays' | 'since'>[],
  platformPubkey: string,
  { timeoutMs = 6000, open = openWorkerRelay }: { timeoutMs?: number; open?: OpenRelay } = {},
): Promise<ReceiptQuery> {
  const filters = new Map<string, RelayFilter>()
  for (const z of pending) {
    for (const relay of receiptRelays(z.walletPubkey, z.relays)) {
      const f = filters.get(relay) ?? { kinds: [ZAP_RECEIPT_KIND], authors: [], '#p': [platformPubkey], since: Number.MAX_SAFE_INTEGER }
      if (!f.authors.includes(z.walletPubkey)) f.authors.push(z.walletPubkey)
      f.since = Math.min(f.since, z.since - CLOCK_SKEW_SECS)
      filters.set(relay, f)
    }
  }
  const seen = new Map<string, unknown>()
  const relays = await Promise.all(
    [...filters].map(([relay, filter]) =>
      queryRelay(relay, filter, open, timeoutMs, (e) => {
        const id = (e as { id?: unknown } | null)?.id
        if (typeof id === 'string' && !seen.has(id)) seen.set(id, e)
      }),
    ),
  )
  return { events: [...seen.values()], relays }
}

async function queryRelay(
  relay: string,
  filter: RelayFilter,
  open: OpenRelay,
  timeoutMs: number,
  onEvent: (e: unknown) => void,
): Promise<RelayOutcome> {
  const deadline = Date.now() + timeoutMs
  let ws: RelaySocket
  try {
    ws = await open(relay, timeoutMs)
  } catch (e) {
    return { relay, status: 'error', message: e instanceof Error ? e.message : String(e) }
  }
  const sub = `z${crypto.randomUUID().slice(0, 8)}`
  let events = 0
  const outcome = await new Promise<RelayOutcome>((resolve) => {
    const timer = setTimeout(() => resolve({ relay, status: 'timeout', events }), Math.max(0, deadline - Date.now()))
    const finish = (o: RelayOutcome) => {
      clearTimeout(timer)
      resolve(o)
    }
    ws.addEventListener('message', (m) => {
      let msg: unknown
      try {
        msg = JSON.parse(String(m.data))
      } catch {
        return
      }
      if (!Array.isArray(msg) || msg[1] !== sub) return
      if (msg[0] === 'EVENT') {
        events++
        onEvent(msg[2])
      } else if (msg[0] === 'EOSE') finish({ relay, status: 'eose', events })
      else if (msg[0] === 'CLOSED') finish({ relay, status: 'error', message: `relay closed subscription: ${String(msg[2] ?? '').slice(0, 200)}` })
    })
    ws.addEventListener('close', () => finish({ relay, status: 'error', message: 'relay closed the connection' }))
    ws.addEventListener('error', () => finish({ relay, status: 'error', message: 'relay connection error' }))
    try {
      ws.send(JSON.stringify(['REQ', sub, filter]))
    } catch {
      finish({ relay, status: 'error', message: 'relay connection lost' })
    }
  })
  try {
    ws.send(JSON.stringify(['CLOSE', sub]))
    ws.close(1000, 'done')
  } catch {
    // already closed
  }
  return outcome
}

export interface ZapCheck<T> extends ReceiptMatches<T> {
  relays: RelayOutcome[]
  /** At least one relay answered, so finding nothing means no receipt yet rather than no data. */
  reachable: boolean
}

/** Queries the relays once for every pending zap and matches what comes back. Logs relay failures and rejected receipts. */
export async function checkZaps<T extends PendingZap>(
  pending: readonly T[],
  platformPubkey: string,
  opts?: { timeoutMs?: number; open?: OpenRelay },
): Promise<ZapCheck<T>> {
  const { events, relays } = await queryReceipts(pending, platformPubkey, opts)
  const matches = await matchReceipts(events, pending)
  const failed = relays.filter((r) => r.status !== 'eose')
  if (failed.length) console.warn('zap: relays without a clean answer', { relays: failed })
  for (const r of matches.rejected) console.warn('zap: receipt rejected', { bolt11: r.zap.bolt11.slice(0, 24), event: r.eventId, reason: r.reason })
  return { ...matches, relays, reachable: relays.some((r) => r.status !== 'error') }
}
