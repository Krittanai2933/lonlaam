import { type ChildProcess, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { decodeBolt11 } from '../src/lightning/bolt11'
import {
  type OpenRelay,
  type PendingZap,
  type RelaySocket,
  buildZapRequest,
  checkZapInvoice,
  matchReceipts,
  parseZapSignerKey,
  queryReceipts,
  receiptRelays,
  validateZapReceipt,
  type ZapRequest,
} from '../src/lightning/zap'
// @ts-expect-error untyped JS fixture
import { startRelay } from '../scripts/mock-relay.mjs'
// @ts-expect-error untyped JS fixture
import { encodeBolt11, newPreimage } from './fixtures/bolt11-encode.mjs'

const WOS = 'be1d89794bf92de5dd64c1e60f6a2c70c140abac9932418fee30c5c637fe9479'
const key = (label: string) => createHash('sha256').update(label).digest()
const platform = parseZapSignerKey(key('test platform zap signer').toString('hex'))
const walletSk = key('test wallet provider')
const walletPk = getPublicKey(walletSk)
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

interface Issued {
  request: ZapRequest
  bolt11: string
  preimage: string
  paymentHash: string
  zap: PendingZap
}

function issue(amountMsat = 10_000): Issued {
  const request = buildZapRequest(platform, { amountMsat, relays: ['wss://relay.damus.io'], payUrl: 'https://walletofsatoshi.com/.well-known/lnurlp/kritta' })
  const { preimage, paymentHash } = newPreimage()
  const bolt11: string = encodeBolt11({ amountMsat, paymentHash, descriptionHash: sha256(request.json) })
  return { request, bolt11, preimage, paymentHash, zap: { walletPubkey: walletPk, zapRequestId: request.id, relays: ['wss://relay.damus.io'], bolt11, since: request.createdAt } }
}

/** A kind-9735 receipt shaped like the one Wallet of Satoshi published on 2026-12-02. */
function receipt(inv: Issued, over: { sk?: Uint8Array; bolt11?: string; description?: string; preimage?: string | null } = {}) {
  const tags = [
    ['p', platform.pubkey],
    ['P', platform.pubkey],
    ['bolt11', over.bolt11 ?? inv.bolt11],
    ['description', over.description ?? inv.request.json],
  ]
  const preimage = over.preimage === undefined ? inv.preimage : over.preimage
  if (preimage !== null) tags.push(['preimage', preimage])
  const signed = finalizeEvent({ kind: 9735, created_at: inv.request.createdAt + 5, content: '', tags }, over.sk ?? walletSk)
  return JSON.parse(JSON.stringify(signed)) as typeof signed
}

describe('zap request and invoice', () => {
  it('signs a kind-9734 request addressed to the platform with amount, relays and lnurl', () => {
    const { request } = issue(21_000)
    const ev = JSON.parse(request.json)
    expect(ev.kind).toBe(9734)
    expect(ev.pubkey).toBe(platform.pubkey)
    expect(ev.id).toBe(request.id)
    expect(ev.tags).toContainEqual(['p', platform.pubkey])
    expect(ev.tags).toContainEqual(['amount', '21000'])
    expect(ev.tags).toContainEqual(['relays', 'wss://relay.damus.io'])
    expect(ev.tags.find((t: string[]) => t[0] === 'lnurl')?.[1]).toMatch(/^lnurl1/)
  })

  it('accepts an invoice whose description hash commits to the request', async () => {
    const inv = issue()
    expect(await checkZapInvoice(decodeBolt11(inv.bolt11), inv.request)).toBe('ok')
  })

  it('rejects an invoice that commits to something else, or to nothing', async () => {
    const inv = issue()
    const other = issue()
    expect(await checkZapInvoice(decodeBolt11(other.bolt11), inv.request)).toBe('description_hash_mismatch')
    const plain: string = encodeBolt11({ amountMsat: 10_000, paymentHash: inv.paymentHash })
    expect(await checkZapInvoice(decodeBolt11(plain), inv.request)).toBe('no_description_hash')
  })

  it('rejects a malformed signer key', () => {
    expect(() => parseZapSignerKey(undefined)).toThrow(/ZAP_SIGNER_KEY/)
    expect(() => parseZapSignerKey('abcd')).toThrow(/ZAP_SIGNER_KEY/)
  })
})

describe('validateZapReceipt', () => {
  it('accepts a receipt from the wallet for our invoice and request', async () => {
    const inv = issue()
    const r = receipt(inv)
    expect(await validateZapReceipt(r, inv.zap)).toEqual({ status: 'valid', receiptId: r.id, preimage: inv.preimage, paidAt: r.created_at })
  })

  it('accepts a receipt without a preimage', async () => {
    const inv = issue()
    expect(await validateZapReceipt(receipt(inv, { preimage: null }), inv.zap)).toMatchObject({ status: 'valid', preimage: null })
  })

  it('rejects a forged signature', async () => {
    const inv = issue()
    const forged = { ...receipt(inv), sig: receipt(issue()).sig }
    expect(await validateZapReceipt(forged, inv.zap)).toEqual({ status: 'invalid', reason: 'bad_signature' })
  })

  it('rejects tampered content under the original signature', async () => {
    const inv = issue()
    const r = receipt(inv)
    const tampered = { ...r, tags: r.tags.map((t) => (t[0] === 'bolt11' ? ['bolt11', issue().bolt11] : t)) }
    expect(await validateZapReceipt(tampered, inv.zap)).toEqual({ status: 'invalid', reason: 'bad_signature' })
  })

  it('rejects a validly signed receipt from someone other than the wallet', async () => {
    const inv = issue()
    expect(await validateZapReceipt(receipt(inv, { sk: key('impostor') }), inv.zap)).toEqual({ status: 'invalid', reason: 'wrong_author' })
  })

  it('rejects a receipt for a different invoice', async () => {
    const inv = issue()
    expect(await validateZapReceipt(receipt(inv, { bolt11: issue().bolt11 }), inv.zap)).toEqual({ status: 'invalid', reason: 'bolt11_mismatch' })
  })

  it('rejects a receipt for a smaller invoice with the same payment hash and request', async () => {
    const inv = issue(10_000)
    const cheaper: string = encodeBolt11({ amountMsat: 1_000, paymentHash: inv.paymentHash, descriptionHash: sha256(inv.request.json) })
    expect(await validateZapReceipt(receipt(inv, { bolt11: cheaper }), inv.zap)).toEqual({ status: 'invalid', reason: 'bolt11_mismatch' })
  })

  it('rejects a receipt whose description is not our zap request', async () => {
    const inv = issue(10_000)
    const other = issue(20_000)
    expect(await validateZapReceipt(receipt(inv, { description: other.request.json }), inv.zap)).toEqual({ status: 'invalid', reason: 'description_mismatch' })
    const spoofed = JSON.stringify({ ...JSON.parse(other.request.json), id: inv.request.id })
    expect(await validateZapReceipt(receipt(inv, { description: spoofed }), inv.zap)).toEqual({ status: 'invalid', reason: 'description_mismatch' })
  })

  it('rejects a preimage that does not hash to the payment hash', async () => {
    const inv = issue()
    expect(await validateZapReceipt(receipt(inv, { preimage: newPreimage().preimage }), inv.zap)).toEqual({ status: 'invalid', reason: 'preimage_mismatch' })
    expect(await validateZapReceipt(receipt(inv, { preimage: 'not-hex' }), inv.zap)).toEqual({ status: 'invalid', reason: 'preimage_mismatch' })
  })

  it('rejects things that are not receipts', async () => {
    const inv = issue()
    expect(await validateZapReceipt(null, inv.zap)).toEqual({ status: 'invalid', reason: 'not_a_receipt' })
    expect(await validateZapReceipt(JSON.parse(inv.request.json), inv.zap)).toEqual({ status: 'invalid', reason: 'not_a_receipt' })
  })
})

describe('matchReceipts', () => {
  it('settles each invoice once however many receipts arrive, and reports forgeries', async () => {
    const a = issue()
    const b = issue()
    const unpaid = issue()
    const forged = { ...receipt(a), sig: receipt(b).sig }
    const first = receipt(a)
    const events = [forged, first, first, receipt(a), receipt(b), receipt(issue())]
    const { paid, rejected } = await matchReceipts(events, [a.zap, b.zap, unpaid.zap])
    expect(paid.map((p) => p.zap)).toEqual([a.zap, b.zap])
    expect(paid[0]!.receipt.receiptId).toBe(first.id)
    expect(rejected).toEqual([{ zap: a.zap, eventId: forged.id, reason: 'bad_signature' }])
  })
})

describe('receiptRelays', () => {
  it('always listens where Wallet of Satoshi really publishes, plus the requested relays', () => {
    expect(receiptRelays(WOS, ['wss://relay.damus.io', 'wss://nostr.wine', 'wss://nos.lol'])).toEqual(['wss://nos.lol', 'wss://relay.primal.net', 'wss://relay.snort.social'])
    expect(receiptRelays(walletPk, ['wss://relay.damus.io', 'wss://nostr.mom'])).toEqual(['wss://nostr.mom'])
  })
})

const openNode: OpenRelay = (url) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    ws.addEventListener('open', () => resolve(ws as unknown as RelaySocket))
    ws.addEventListener('error', () => reject(new Error(`cannot reach ${url}`)))
  })

describe('queryReceipts against the mock relay', () => {
  let relay: { url: string; close: () => Promise<void> }
  let reqs: unknown[][]
  const counting: OpenRelay = async (url, t) => {
    const ws = await openNode(url, t)
    return {
      addEventListener: ws.addEventListener.bind(ws),
      close: ws.close.bind(ws),
      send: (data: string) => {
        const msg = JSON.parse(data)
        if (msg[0] === 'REQ') reqs.push(msg)
        ws.send(data)
      },
    } as RelaySocket
  }

  beforeAll(async () => {
    relay = await startRelay({ port: 0, log: () => {} })
  })
  afterAll(() => relay.close())

  async function publish(ev: object) {
    const ws = await openNode(relay.url, 2000)
    await new Promise<void>((resolve) => {
      ws.addEventListener('message', () => resolve())
      ws.send(JSON.stringify(['EVENT', ev]))
    })
    ws.close()
  }

  it('finds receipts for many invoices with one REQ per relay, and survives a dead relay', async () => {
    reqs = []
    const a = issue()
    const b = issue()
    const otherWalletSk = key('second wallet provider')
    const c = issue()
    c.zap.walletPubkey = getPublicKey(otherWalletSk)
    for (const z of [a, b, c]) z.zap.relays = [relay.url, 'ws://127.0.0.1:1']
    await publish(receipt(a))
    await publish(receipt(c, { sk: otherWalletSk }))
    await publish(receipt(issue(), { sk: key('unrelated author') }))

    const result = await queryReceipts([a.zap, b.zap, c.zap], platform.pubkey, { open: counting, timeoutMs: 2000 })
    expect(result.relays).toContainEqual({ relay: relay.url, status: 'eose', events: 2 })
    expect(result.relays.find((r) => r.relay === 'ws://127.0.0.1:1')?.status).toBe('error')
    expect(reqs).toHaveLength(1)
    expect(reqs[0]![2]).toMatchObject({ kinds: [9735], authors: [walletPk, c.zap.walletPubkey], '#p': [platform.pubkey] })

    const { paid } = await matchReceipts(result.events, [a.zap, b.zap, c.zap])
    expect(paid.map((p) => p.zap)).toEqual([a.zap, c.zap])
  })
})

describe('mock wallet zap mode end to end', () => {
  const port = 20_000 + Math.floor(Math.random() * 20_000)
  let relay: { url: string; close: () => Promise<void> }
  let wallet: ChildProcess

  beforeAll(async () => {
    relay = await startRelay({ port: 0, log: () => {} })
    wallet = spawn(process.execPath, [new URL('../scripts/mock-wallet.mjs', import.meta.url).pathname], {
      env: { ...process.env, MOCK_WALLET_PORT: String(port), MOCK_RELAY_URL: relay.url },
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    await new Promise<void>((resolve) => wallet.stdout!.on('data', (d) => String(d).includes(`[mock-wallet] http://localhost:${port}`) && resolve()))
  })
  afterAll(async () => {
    wallet.kill()
    await relay.close()
  })

  it('issues a zap invoice without verify and publishes a receipt the platform accepts once paid', async () => {
    const base = `http://localhost:${port}`
    const meta = (await (await fetch(`${base}/.well-known/lnurlp/zap`)).json()) as { callback: string; allowsNostr?: boolean; nostrPubkey: string }
    expect(meta).toMatchObject({ allowsNostr: true, nostrPubkey: expect.stringMatching(/^[0-9a-f]{64}$/) })
    const lud21 = (await (await fetch(`${base}/.well-known/lnurlp/alice`)).json()) as { allowsNostr?: boolean }
    expect(lud21.allowsNostr).toBeUndefined()

    const request = buildZapRequest(platform, { amountMsat: 10_000, relays: [relay.url], payUrl: `${base}/.well-known/lnurlp/zap` })
    const cb = new URL(meta.callback)
    cb.searchParams.set('amount', '10000')
    cb.searchParams.set('nostr', request.json)
    const invoice = (await (await fetch(cb)).json()) as { pr: string; verify?: string }
    expect(invoice.verify).toBeUndefined()
    const decoded = decodeBolt11(invoice.pr)
    expect(await checkZapInvoice(decoded, request)).toBe('ok')

    const zap: PendingZap = { walletPubkey: meta.nostrPubkey, zapRequestId: request.id, relays: [relay.url], bolt11: invoice.pr, since: request.createdAt }
    const before = await queryReceipts([zap], platform.pubkey, { open: openNode, timeoutMs: 2000 })
    expect((await matchReceipts(before.events, [zap])).paid).toEqual([])

    expect(await (await fetch(`${base}/pay/${decoded.paymentHash}`, { method: 'POST' })).json()).toEqual({ ok: true, receipt: 'published' })
    const after = await queryReceipts([zap], platform.pubkey, { open: openNode, timeoutMs: 2000 })
    const { paid } = await matchReceipts(after.events, [zap])
    expect(paid).toHaveLength(1)
    expect(createHash('sha256').update(Buffer.from(paid[0]!.receipt.preimage!, 'hex')).digest('hex')).toBe(decoded.paymentHash)
  })
})
