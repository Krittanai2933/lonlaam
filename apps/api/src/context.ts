import { drizzle } from 'drizzle-orm/d1'
import * as schema from './db/schema'
import type { CreatorRow } from './db/schema'
import type { LnurlOptions, ZapConfig } from './lightning/lnurl'
import { parseZapSignerKey } from './lightning/zap'

export type Db = ReturnType<typeof getDb>
export const getDb = (d1: D1Database) => drizzle(d1, { schema })

export interface AppEnv {
  Bindings: Env
  Variables: {
    db: Db
    creator: CreatorRow
    /** SHA-256 of the current bearer token (for logout). */
    sessionHash: string
  }
}

export const lnurlOptions = (env: Env): LnurlOptions => ({ allowInsecure: env.ALLOW_INSECURE_LNURL === 'true', zap: zapConfig(env) })

let zapCache: { key: string; relays: string; config: ZapConfig | undefined } | undefined

/**
 * Zap confirmation is on only with a valid ZAP_SIGNER_KEY; a malformed one is logged and treated as
 * unset. Cached per isolate: deriving the public key costs CPU on every request otherwise.
 */
function zapConfig(env: Env): ZapConfig | undefined {
  const key = env.ZAP_SIGNER_KEY ?? ''
  if (zapCache?.key === key && zapCache.relays === env.ZAP_RELAYS) return zapCache.config
  let config: ZapConfig | undefined
  if (key) {
    try {
      config = { signer: parseZapSignerKey(key), relays: env.ZAP_RELAYS.split(/[\s,]+/).filter(Boolean) }
    } catch (e) {
      console.error('zap: disabled', { error: e instanceof Error ? e.message : String(e) })
    }
  }
  zapCache = { key, relays: env.ZAP_RELAYS, config }
  return config
}

export const publicOrigin = (env: Env, requestUrl: string) => env.PUBLIC_ORIGIN || new URL(requestUrl).origin

/**
 * Base URL for R2 objects: the bucket's public domain when MEDIA_ORIGIN is set (no Worker
 * request per image), else this Worker's /media route (local dev).
 */
export const mediaBase = (env: Env, requestUrl: string) => env.MEDIA_ORIGIN || `${publicOrigin(env, requestUrl)}/media`
