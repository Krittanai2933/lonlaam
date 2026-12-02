/**
 * LNURL-pay (LUD-06/16), comments (LUD-12), and payment confirmation through LUD-21 `verify`
 * or, for wallets without it, NIP-57 zap receipts (./zap.ts).
 */
import { ApiError } from '../lib/errors'
import { fetchJsonLimited } from '../lib/util'
import { type DecodedBolt11, decodeBolt11 } from './bolt11'
import { type ZapRequest, type ZapSigner, buildZapRequest, checkZapInvoice, checkZaps } from './zap'

export interface ZapConfig {
  signer: ZapSigner
  /** Relays named in our zap requests and searched for receipts. */
  relays: string[]
}

export interface LnurlOptions {
  /** Dev only: allow http:// and host:port domains (for a local mock wallet). */
  allowInsecure: boolean
  /** Absent when ZAP_SIGNER_KEY is unset: addresses without LUD-21 are refused. */
  zap?: ZapConfig
}

export interface PayRequest {
  callback: string
  minSendable: number
  maxSendable: number
  commentAllowed: number
  /** NIP-57: the key the wallet signs zap receipts with; null when it doesn't do zaps. */
  nostrPubkey: string | null
}

interface ConfirmMethods {
  lud21: { verifyUrl: string }
  zap: { walletPubkey: string; zapRequestId: string; relays: string[] }
}

/** How the platform learns that the creator's wallet received an invoice's payment. */
export type Confirm<M extends keyof ConfirmMethods = keyof ConfirmMethods> = { [K in M]: { method: K } & ConfirmMethods[K] }[M]

export type CallbackInvoice =
  | { pr: string; confirm: Confirm<'lud21'> }
  /** The invoice must commit to `zapRequest` (checkInvoiceCommitment) before anyone pays it. */
  | { pr: string; confirm: Confirm<'zap'>; zapRequest: ZapRequest }

/** The invoice a confirmation refers to. */
export interface IssuedInvoice {
  bolt11: string
  /** Unix ms. */
  createdAt: number
}

export interface VerifyResult {
  settled: boolean
  preimage: string | null
}

const NAME_RE = /^[a-z0-9\-_.+]{1,64}$/
const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const DEV_DOMAIN_RE = /^(?:localhost|127\.0\.0\.1|[a-z0-9.-]+)(?::\d{1,5})?$/

/** Normalizes and validates a Lightning Address; returns its LUD-16 well-known URL. */
export function lightningAddressUrl(address: string, opts: LnurlOptions): { address: string; url: string } {
  const normalized = address.trim().toLowerCase()
  const at = normalized.lastIndexOf('@')
  const name = normalized.slice(0, at)
  const domain = normalized.slice(at + 1)
  const domainOk = DOMAIN_RE.test(domain) || (opts.allowInsecure && DEV_DOMAIN_RE.test(domain))
  if (at < 1 || !NAME_RE.test(name) || !domainOk) {
    throw new ApiError(422, 'validation_failed', 'invalid Lightning Address', [
      { path: 'lightningAddress', message: 'expected name@domain' },
    ])
  }
  const scheme = opts.allowInsecure && !DOMAIN_RE.test(domain) ? 'http' : 'https'
  return { address: normalized, url: `${scheme}://${domain}/.well-known/lnurlp/${name}` }
}

function checkUrl(raw: unknown, what: string, opts: LnurlOptions): string {
  if (typeof raw !== 'string') throw lnurlError(`${what} missing`)
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw lnurlError(`${what} is not a URL`)
  }
  if (u.protocol !== 'https:' && !(opts.allowInsecure && u.protocol === 'http:')) {
    throw lnurlError(`${what} must be https`)
  }
  return u.toString()
}

const lnurlError = (msg: string) => new ApiError(502, 'lnurl_error', `LNURL: ${msg}`)

async function get(url: string): Promise<Record<string, unknown>> {
  let body: unknown
  try {
    body = await fetchJsonLimited(url)
  } catch (e) {
    throw lnurlError(e instanceof Error ? e.message : 'request failed')
  }
  if (typeof body !== 'object' || body === null) throw lnurlError('unexpected response')
  const obj = body as Record<string, unknown>
  if (obj.status === 'ERROR') throw lnurlError(String(obj.reason ?? 'wallet returned an error').slice(0, 200))
  return obj
}

export async function fetchPayRequest(address: string, opts: LnurlOptions): Promise<PayRequest> {
  const { url } = lightningAddressUrl(address, opts)
  const r = await get(url)
  if (r.tag !== 'payRequest') throw lnurlError('not a payRequest')
  const minSendable = Number(r.minSendable)
  const maxSendable = Number(r.maxSendable)
  if (!Number.isSafeInteger(minSendable) || !Number.isSafeInteger(maxSendable) || minSendable < 1 || maxSendable < minSendable) {
    // getalby.com (and others) advertise maxSendable 0 when no wallet is connected to the account.
    if (maxSendable === 0) {
      throw new ApiError(422, 'lnurl_cannot_receive', 'LNURL: this Lightning Address cannot receive payments right now (maxSendable is 0)')
    }
    throw lnurlError('invalid min/maxSendable')
  }
  const commentAllowed = Number.isSafeInteger(Number(r.commentAllowed)) ? Math.max(0, Number(r.commentAllowed)) : 0
  const nostrPubkey = r.allowsNostr === true && typeof r.nostrPubkey === 'string' && /^[0-9a-f]{64}$/.test(r.nostrPubkey) ? r.nostrPubkey : null
  return { callback: checkUrl(r.callback, 'callback', opts), minSendable, maxSendable, commentAllowed, nostrPubkey }
}

async function callback(pay: PayRequest, amountMsat: number, comment: string | undefined, zapRequest?: ZapRequest) {
  const u = new URL(pay.callback)
  u.searchParams.set('amount', String(amountMsat))
  // NIP-57: a zap request carries the comment as its content instead.
  if (zapRequest) u.searchParams.set('nostr', zapRequest.json)
  // LUD-12: only send a comment if the wallet accepts one, trimmed to its limit.
  else if (comment && pay.commentAllowed > 0) u.searchParams.set('comment', comment.slice(0, pay.commentAllowed))
  const r = await get(u.toString())
  if (typeof r.pr !== 'string' || r.pr.length === 0) throw lnurlError('callback returned no invoice')
  return r as typeof r & { pr: string }
}

/**
 * An invoice we pay ourselves (forwarding the platform's share): the preimage is our proof,
 * so LUD-21 isn't required. Returns the BOLT11.
 */
export async function requestPlainInvoice(pay: PayRequest, amountMsat: number, comment: string | undefined): Promise<string> {
  return (await callback(pay, amountMsat, comment)).pr
}

/**
 * An invoice from the creator's wallet that the platform can confirm without holding the money.
 * LUD-21 wins whenever the callback offers `verify` (1 subrequest). Otherwise a zap-capable
 * wallet gets a second callback carrying a signed zap request, and its receipt will confirm the
 * payment (2 subrequests; the first invoice is left unpaid).
 */
export async function requestInvoice(
  pay: PayRequest,
  amountMsat: number,
  comment: string | undefined,
  opts: LnurlOptions,
): Promise<CallbackInvoice> {
  const r = await callback(pay, amountMsat, comment)
  if (r.verify !== undefined && r.verify !== null) {
    return { pr: r.pr, confirm: { method: 'lud21', verifyUrl: checkUrl(r.verify, 'verify', opts) } }
  }
  if (!pay.nostrPubkey || !opts.zap) {
    throw new ApiError(
      422,
      'lnurl_verify_unsupported',
      'This wallet can confirm payments neither with LUD-21 nor with Nostr zaps; use a Lightning Address provider that supports one of them.',
    )
  }
  const zapRequest = buildZapRequest(opts.zap.signer, { amountMsat, relays: opts.zap.relays, payUrl: pay.callback, content: comment ?? '' })
  const zapped = await callback(pay, amountMsat, comment, zapRequest)
  return {
    pr: zapped.pr,
    confirm: { method: 'zap', walletPubkey: pay.nostrPubkey, zapRequestId: zapRequest.id, relays: opts.zap.relays },
    zapRequest,
  }
}

/** Throws lnurl_error unless a zap invoice's description hash commits to our zap request. */
export async function checkInvoiceCommitment(cb: CallbackInvoice, invoice: DecodedBolt11): Promise<void> {
  if (!('zapRequest' in cb)) return
  const check = await checkZapInvoice(invoice, cb.zapRequest)
  if (check !== 'ok') throw lnurlError(`zap invoice does not commit to our zap request (${check})`)
}

/** LUD-21. Throws on network/format errors so the caller can back off and retry. */
async function verifyPayment(verifyUrl: string): Promise<VerifyResult> {
  const r = await get(verifyUrl)
  if (r.status !== 'OK') throw new Error('verify: unexpected status')
  const settled = r.settled === true
  // Only a 32-byte hex preimage can prove anything. coinOS settles coinOS-to-coinOS payments
  // internally and returns a UUID here instead; treat that like no preimage (trust `settled`),
  // or the payment would never count.
  const preimage = typeof r.preimage === 'string' && /^[0-9a-f]{64}$/i.test(r.preimage) ? r.preimage.toLowerCase() : null
  return { settled, preimage }
}

/** One zap receipt lookup: a subrequest per relay. ProjectRoom batches its zaps instead. */
async function checkZap(c: Confirm<'zap'>, invoice: IssuedInvoice, opts: LnurlOptions): Promise<VerifyResult> {
  if (!opts.zap) throw new Error('zap: ZAP_SIGNER_KEY is not set')
  const zap = { ...c, bolt11: invoice.bolt11, since: Math.floor(invoice.createdAt / 1000) }
  const { paid, reachable } = await checkZaps([zap], opts.zap.signer.pubkey)
  if (!paid.length && !reachable) throw new Error('zap: no relay answered')
  return { settled: paid.length > 0, preimage: paid[0]?.receipt.preimage ?? null }
}

const checkers: { [M in keyof ConfirmMethods]: (c: Confirm<M>, invoice: IssuedInvoice, opts: LnurlOptions) => Promise<VerifyResult> } = {
  lud21: (c) => verifyPayment(c.verifyUrl),
  zap: checkZap,
}

/** Asks whether the invoice behind `confirm` is paid. Throws on network/format errors. */
export function checkPayment<M extends keyof ConfirmMethods>(confirm: Confirm<M>, invoice: IssuedInvoice, opts: LnurlOptions): Promise<VerifyResult> {
  return checkers[confirm.method](confirm, invoice, opts)
}

/**
 * Checks that an address resolves and that the platform can confirm payments to it (LUD-21, or
 * a zap invoice that commits to our request), by requesting and discarding an invoice for
 * minSendable. Costs 2 subrequests, 3 for a zap wallet.
 */
export async function probeLightningAddress(address: string, opts: LnurlOptions): Promise<string> {
  const { address: normalized } = lightningAddressUrl(address, opts)
  const pay = await fetchPayRequest(normalized, opts)
  const cb = await requestInvoice(pay, pay.minSendable, undefined, opts)
  if ('zapRequest' in cb) {
    let invoice
    try {
      invoice = decodeBolt11(cb.pr)
    } catch {
      throw lnurlError('wallet returned an invalid invoice')
    }
    await checkInvoiceCommitment(cb, invoice)
  }
  return normalized
}
