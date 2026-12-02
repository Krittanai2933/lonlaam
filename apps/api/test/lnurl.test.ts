import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../src/lib/errors'
import { decodeBolt11 } from '../src/lightning/bolt11'
import { checkInvoiceCommitment, checkPayment, fetchPayRequest, lightningAddressUrl, requestInvoice } from '../src/lightning/lnurl'
import { parseZapSignerKey } from '../src/lightning/zap'
// @ts-expect-error untyped JS fixture
import { encodeBolt11, newPreimage } from './fixtures/bolt11-encode.mjs'

const secure = { allowInsecure: false }
const jsonResponse = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })

afterEach(() => vi.restoreAllMocks())

describe('lightningAddressUrl', () => {
  it('maps name@domain to the LUD-16 well-known URL', () => {
    expect(lightningAddressUrl(' Alice@Example.com ', secure)).toEqual({
      address: 'alice@example.com',
      url: 'https://example.com/.well-known/lnurlp/alice',
    })
  })
  it('rejects localhost unless insecure mode is on', () => {
    expect(() => lightningAddressUrl('a@localhost:8787', secure)).toThrow(ApiError)
    expect(lightningAddressUrl('a@localhost:8787', { allowInsecure: true }).url).toBe('http://localhost:8787/.well-known/lnurlp/a')
  })
  it('rejects garbage', () => {
    for (const bad of ['alice', '@example.com', 'alice@', 'al ice@example.com', 'a@exa_mple.com']) {
      expect(() => lightningAddressUrl(bad, secure), bad).toThrow(ApiError)
    }
  })
})

describe('LNURL-pay', () => {
  const payReq = {
    tag: 'payRequest',
    callback: 'https://example.com/cb?x=1',
    minSendable: 1000,
    maxSendable: 1_000_000,
    commentAllowed: 5,
    metadata: '[]',
  }

  it('parses a payRequest', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(payReq))
    await expect(fetchPayRequest('alice@example.com', secure)).resolves.toEqual({
      callback: 'https://example.com/cb?x=1',
      minSendable: 1000,
      maxSendable: 1_000_000,
      commentAllowed: 5,
      nostrPubkey: null,
    })
  })

  it('reads the zap key only when the wallet allows Nostr and the key is 64 hex', async () => {
    const nostrPubkey = 'be1d89794bf92de5dd64c1e60f6a2c70c140abac9932418fee30c5c637fe9479'
    const spy = vi.spyOn(globalThis, 'fetch')
    for (const [extra, expected] of [
      [{ allowsNostr: true, nostrPubkey }, nostrPubkey],
      [{ allowsNostr: false, nostrPubkey }, null],
      [{ allowsNostr: true, nostrPubkey: 'npub1xyz' }, null],
      [{ allowsNostr: true }, null],
    ] as const) {
      spy.mockResolvedValueOnce(jsonResponse({ ...payReq, ...extra }))
      expect((await fetchPayRequest('alice@example.com', secure)).nostrPubkey).toBe(expected)
    }
  })

  it('rejects an http callback', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ ...payReq, callback: 'http://example.com/cb' }))
    await expect(fetchPayRequest('alice@example.com', secure)).rejects.toMatchObject({ code: 'lnurl_error' })
  })

  it('flags maxSendable 0 as an address that cannot receive', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ ...payReq, maxSendable: 0 }))
    await expect(fetchPayRequest('alice@example.com', secure)).rejects.toMatchObject({ code: 'lnurl_cannot_receive' })
  })

  it('passes amount, trims the comment and requires a verify URL', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ pr: 'lnbc1...', verify: 'https://example.com/v/1' }))
    const pay = { callback: payReq.callback, minSendable: 1000, maxSendable: 1_000_000, commentAllowed: 5, nostrPubkey: null }
    await expect(requestInvoice(pay, 21_000, 'hello world', secure)).resolves.toEqual({
      pr: 'lnbc1...',
      confirm: { method: 'lud21', verifyUrl: 'https://example.com/v/1' },
    })
    const called = new URL(String(spy.mock.calls[0]![0]))
    expect(called.searchParams.get('x')).toBe('1')
    expect(called.searchParams.get('amount')).toBe('21000')
    expect(called.searchParams.get('comment')).toBe('hello')

    spy.mockResolvedValue(jsonResponse({ pr: 'lnbc1...' }))
    await expect(requestInvoice(pay, 21_000, undefined, secure)).rejects.toMatchObject({ code: 'lnurl_verify_unsupported' })
  })

  it('surfaces wallet errors', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ status: 'ERROR', reason: 'nope' }))
    await expect(fetchPayRequest('alice@example.com', secure)).rejects.toMatchObject({ code: 'lnurl_error', message: 'LNURL: nope' })
  })

  it('refuses oversized responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('x'.repeat(70_000)))
    await expect(fetchPayRequest('alice@example.com', secure)).rejects.toMatchObject({ code: 'lnurl_error' })
  })
})

describe('requestInvoice for a wallet without LUD-21', () => {
  const walletPubkey = 'be1d89794bf92de5dd64c1e60f6a2c70c140abac9932418fee30c5c637fe9479'
  const pay = { callback: 'https://wos.example/cb', minSendable: 1000, maxSendable: 1_000_000, commentAllowed: 255, nostrPubkey: walletPubkey }
  const signer = parseZapSignerKey(createHash('sha256').update('lnurl test signer').digest('hex'))
  const withZap = { allowInsecure: false, zap: { signer, relays: ['wss://nostr.wine', 'wss://relay.damus.io'] } }

  it('still prefers LUD-21 when the callback offers verify', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ pr: 'lnbc1...', verify: 'https://wos.example/v/1' }))
    await expect(requestInvoice(pay, 21_000, 'hi', withZap)).resolves.toEqual({
      pr: 'lnbc1...',
      confirm: { method: 'lud21', verifyUrl: 'https://wos.example/v/1' },
    })
    expect(spy).toHaveBeenCalledTimes(1)
    expect(new URL(String(spy.mock.calls[0]![0])).searchParams.has('nostr')).toBe(false)
  })

  it('asks again with a signed zap request carrying the comment', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({ pr: 'lnbc-plain' })).mockResolvedValueOnce(jsonResponse({ pr: 'lnbc-zap' }))
    const cb = await requestInvoice(pay, 21_000, 'go team', withZap)
    const second = new URL(String(spy.mock.calls[1]![0]))
    const request = JSON.parse(second.searchParams.get('nostr')!)
    expect(second.searchParams.has('comment')).toBe(false)
    expect(request).toMatchObject({ kind: 9734, pubkey: signer.pubkey, content: 'go team' })
    expect(cb).toEqual({
      pr: 'lnbc-zap',
      confirm: { method: 'zap', walletPubkey, zapRequestId: request.id, relays: ['wss://nostr.wine', 'wss://relay.damus.io'] },
      zapRequest: expect.objectContaining({ id: request.id }),
    })
  })

  it('is refused when zap confirmation is off or the wallet has no zap key', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse({ pr: 'lnbc1...' }))
    await expect(requestInvoice(pay, 21_000, undefined, secure)).rejects.toMatchObject({ code: 'lnurl_verify_unsupported' })
    await expect(requestInvoice({ ...pay, nostrPubkey: null }, 21_000, undefined, withZap)).rejects.toMatchObject({ code: 'lnurl_verify_unsupported' })
  })

  it('rejects a zap invoice that does not commit to our request', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse({ pr: 'lnbc1...' }))
    const cb = await requestInvoice(pay, 21_000, undefined, withZap)
    const { paymentHash } = newPreimage()
    const sha = (s: string) => createHash('sha256').update(s).digest('hex')
    const honest = decodeBolt11(encodeBolt11({ amountMsat: 21_000, paymentHash, descriptionHash: sha((cb as { zapRequest: { json: string } }).zapRequest.json) }))
    const other = decodeBolt11(encodeBolt11({ amountMsat: 21_000, paymentHash, descriptionHash: sha('something else') }))
    await expect(checkInvoiceCommitment(cb, honest)).resolves.toBeUndefined()
    await expect(checkInvoiceCommitment(cb, other)).rejects.toMatchObject({ code: 'lnurl_error' })
  })
})

describe('checkPayment (LUD-21)', () => {
  const lud21 = { method: 'lud21', verifyUrl: 'https://example.com/v/1' } as const
  const invoice = { bolt11: 'lnbc1', createdAt: 0 }
  it('reads settled + preimage', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ status: 'OK', settled: true, preimage: 'AB'.repeat(32), pr: 'x' }))
    await expect(checkPayment(lud21, invoice, secure)).resolves.toEqual({ settled: true, preimage: 'ab'.repeat(32) })
  })
  it('drops a preimage that is not 32-byte hex (coinOS internal payments send a UUID)', async () => {
    const preimage = '7fd2dde2-f8dc-4022-a42c-0c6d68a6e67a'
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ status: 'OK', settled: true, preimage, pr: 'x' }))
    await expect(checkPayment(lud21, invoice, secure)).resolves.toEqual({ settled: true, preimage: null })
  })
  it('treats unsettled as not paid', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ status: 'OK', settled: false, preimage: null, pr: 'x' }))
    await expect(checkPayment(lud21, invoice, secure)).resolves.toEqual({ settled: false, preimage: null })
  })
})
