import { decode as refDecode } from 'light-bolt11-decoder'
import { describe, expect, it } from 'vitest'
import { Bolt11Error, decodeBolt11 } from '../src/lightning/bolt11'
// @ts-expect-error untyped JS fixture
import { encodeBolt11, newPreimage } from './fixtures/bolt11-encode.mjs'

const WOS_ZAP_INVOICE =
  'lnbc100n1p4sl4xqpp5lpe3nqs5nvv3w4twxrh78k4wjpd9g9adp4wzf0k483gzarez62rqhp5vfmyvxs883crs9jsjw5sr0h4jv3enua78jkss8r9nepctdszw5tqcqzzsxqyz5vqsp50n74kuu3gjxcwya6rhf2znpxh03qnrtvl04u6ls6kp850xvmwj0q9qxpqysgqmhpxjhmeyte9lxsqv7capweancshw73xzlx0xkz99uh9qn7clye4uvxff3a3cekv8eq2smwvxsxvz5340xduzdyfjf4hl5dq2nrs2zcplx4s6m'

describe('decodeBolt11', () => {
  it('decodes amount, timestamp, expiry and payment hash', () => {
    const { paymentHash } = newPreimage()
    const pr: string = encodeBolt11({ amountMsat: 21_000, paymentHash, timestamp: 1_700_000_000, expiry: 600 })
    expect(decodeBolt11(pr)).toEqual({ network: 'bc', amountMsat: 21_000, timestamp: 1_700_000_000, expiry: 600, paymentHash, descriptionHash: null })
  })

  it('agrees with an independent decoder', () => {
    const { paymentHash } = newPreimage()
    const pr: string = encodeBolt11({ amountMsat: 1_234_500, paymentHash, expiry: 86_400 })
    const ref = refDecode(pr)
    const get = (name: string) => ref.sections.find((s: { name: string }) => s.name === name) as { value: unknown } | undefined
    const ours = decodeBolt11(pr)
    expect(String(ours.amountMsat)).toBe(get('amount')?.value)
    expect(ours.paymentHash).toBe(get('payment_hash')?.value)
    expect(ours.expiry).toBe(get('expiry')?.value)
  })

  it('decodes the description hash of a real Wallet of Satoshi zap invoice', () => {
    const ref = refDecode(WOS_ZAP_INVOICE)
    const get = (name: string) => ref.sections.find((s: { name: string }) => s.name === name) as { value: unknown } | undefined
    const ours = decodeBolt11(WOS_ZAP_INVOICE)
    expect(ours.amountMsat).toBe(10_000)
    expect(ours.paymentHash).toBe(get('payment_hash')?.value)
    expect(ours.descriptionHash).toBe(get('description_hash')?.value)
  })

  it('accepts the lightning: prefix and upper case', () => {
    const { paymentHash } = newPreimage()
    const pr: string = encodeBolt11({ amountMsat: 1000, paymentHash })
    expect(decodeBolt11('lightning:' + pr.toUpperCase()).paymentHash).toBe(paymentHash)
  })

  it('rejects a corrupted checksum', () => {
    const { paymentHash } = newPreimage()
    const pr: string = encodeBolt11({ amountMsat: 1000, paymentHash })
    const bad = pr.slice(0, -1) + (pr.endsWith('q') ? 'p' : 'q')
    expect(() => decodeBolt11(bad)).toThrow(Bolt11Error)
  })

  it('rejects truncated input', () => {
    expect(() => decodeBolt11('lnbc1qqqq')).toThrow(Bolt11Error)
  })
})
