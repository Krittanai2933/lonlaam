// The platform owner for local runs: `env.dev.vars.PLATFORM_OWNERS` in wrangler.jsonc lists this id.
// Insert `DEV_OWNER_SQL` into a fresh local D1, then log in with Nostr using `DEV_OWNER_SK`:
// the login finds this account by its pubkey.
import { schnorr } from '@noble/curves/secp256k1.js'

export const DEV_OWNER_ID = 'devplatformowner'
export const DEV_OWNER_SK = Uint8Array.from(Buffer.from('6e616d7075206465762d6f6e6c7920706c6174666f726d206f776e6572206b65', 'hex'))
const pubkey = Buffer.from(schnorr.getPublicKey(DEV_OWNER_SK)).toString('hex')

export const DEV_OWNER_SQL = `INSERT INTO creators (id, nostr_pubkey) VALUES ('${DEV_OWNER_ID}', '${pubkey}')`
