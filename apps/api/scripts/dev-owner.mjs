// The platform owner for local runs: `env.dev.vars.PLATFORM_OWNERS` in wrangler.jsonc lists this id.
// `node scripts/dev-owner.mjs [--persist-to <dir>]` inserts it into the local D1 (after migrations),
// then log in with Nostr using `DEV_OWNER_SK`: the login finds this account by its pubkey.
import { schnorr } from '@noble/curves/secp256k1.js'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const DEV_OWNER_ID = 'devplatformowner'
export const DEV_OWNER_SK = Uint8Array.from(Buffer.from('6e616d7075206465762d6f6e6c7920706c6174666f726d206f776e6572206b65', 'hex'))
const pubkey = Buffer.from(schnorr.getPublicKey(DEV_OWNER_SK)).toString('hex')

const DEV_OWNER_SQL = `INSERT OR IGNORE INTO creators (id, nostr_pubkey) VALUES ('${DEV_OWNER_ID}', '${pubkey}')`

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  execFileSync('npx', ['wrangler', 'd1', 'execute', 'nampu', '--local', '--env', 'dev', '--command', DEV_OWNER_SQL, ...process.argv.slice(2)], { stdio: ['ignore', 'ignore', 'inherit'] })
}
