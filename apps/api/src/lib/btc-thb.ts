import { LIMITS } from '@nampu/types'
import { ApiError } from './errors'
import { fetchJsonLimited } from './util'

const BITKUB_DAILY = 'https://api.bitkub.com/tradingview/history?symbol=BTC_THB&resolution=1D'

const inRange = (satang: number) => Number.isSafeInteger(satang) && satang >= LIMITS.ledger.btcThbRate.min && satang <= LIMITS.ledger.btcThbRate.max

export const rateUnavailable = (date: string, why: string) =>
  new ApiError(502, 'rate_unavailable', `could not get the BTC/THB rate for ${date} (${why}); enter the rate by hand`, [
    { path: 'btcThbRate', message: 'enter the rate by hand' },
  ])

/**
 * Satang per BTC on `date` (YYYY-MM-DD): the close of Bitkub's BTC_THB daily candle for that UTC
 * day, which for today is the latest trade. Bitkub needs no API key and keeps the full history.
 * BTC_THB_RATE_FIXED (baht), set only in --env dev, replaces the fetch so smoke/e2e run offline.
 */
export async function btcThbRateOn(env: Pick<Env, 'BTC_THB_RATE_FIXED'>, date: string): Promise<number> {
  if (env.BTC_THB_RATE_FIXED) return Math.round(Number(env.BTC_THB_RATE_FIXED) * 100)
  const day = Date.parse(date) / 1000
  let body: { s?: unknown; t?: unknown; c?: unknown }
  try {
    body = (await fetchJsonLimited(`${BITKUB_DAILY}&from=${day}&to=${day}`)) as typeof body
  } catch (e) {
    throw rateUnavailable(date, e instanceof Error ? e.message : 'fetch failed')
  }
  const i = Array.isArray(body.t) ? body.t.indexOf(day) : -1
  const close = i >= 0 && Array.isArray(body.c) ? body.c[i] : undefined
  if (typeof close !== 'number') throw rateUnavailable(date, body.s === 'no_data' ? 'no trades that day' : 'unexpected response')
  const satang = Math.round(close * 100)
  if (!inRange(satang)) throw rateUnavailable(date, 'rate out of range')
  return satang
}
