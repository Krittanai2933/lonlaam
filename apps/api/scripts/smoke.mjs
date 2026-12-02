// End-to-end smoke test: mock wallet + `wrangler dev --env dev` with local D1/R2/DO.
//   pnpm --filter @nampu/api smoke
import { spawn, execSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import { finalizeEvent } from 'nostr-tools/pure'
import { DEV_OWNER_ID, DEV_OWNER_SK, DEV_OWNER_SQL } from './dev-owner.mjs'

const API = 'http://localhost:8787'
const WALLET_PORT = 8790
const WALLET = `http://localhost:${WALLET_PORT}`
const RELAY_PORT = 8792
const procs = []
// Each child leads its own process group, and the whole group is killed: SIGTERM to
// `npx wrangler dev` alone leaves wrangler/workerd running on :8787 (breaks a following e2e run).
const cleanup = () =>
  procs.forEach((p) => {
    try {
      process.kill(-p.pid, 'SIGTERM')
    } catch {
      // already gone
    }
  })
process.on('exit', cleanup)

function start(cmd, args, env = {}) {
  const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  const tag = `[${args[0] ?? cmd}]`
  p.stdout.on('data', (d) => process.env.VERBOSE && process.stdout.write(`${tag} ${d}`))
  p.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(`${tag} ${d}`))
  procs.push(p)
  return p
}

async function waitFor(url) {
  for (let i = 0; i < 120; i++) {
    try {
      await fetch(url)
      return
    } catch {
      await sleep(500)
    }
  }
  throw new Error(`timeout waiting for ${url}`)
}

async function call(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(API + path, {
    method,
    headers: {
      ...(body !== undefined && !(body instanceof Uint8Array) && { 'content-type': 'application/json' }),
      ...(token && { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
  })
  const text = await res.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = text
  }
  return { status: res.status, json, headers: res.headers }
}

const step = (name) => console.log(`✓ ${name}`)

execSync('node ../../scripts/ensure-web-dist.mjs', { stdio: 'inherit' })
execSync('rm -rf .wrangler/state && npx wrangler d1 migrations apply nampu --local --env dev', { stdio: 'ignore' })
execSync(`npx wrangler d1 execute nampu --local --env dev --command "${DEV_OWNER_SQL}"`, { stdio: 'ignore' })
start('node', ['scripts/mock-relay.mjs'], { MOCK_RELAY_PORT: String(RELAY_PORT) })
start('node', ['scripts/mock-wallet.mjs'], { MOCK_WALLET_PORT: String(WALLET_PORT), MOCK_RELAY_URL: `ws://localhost:${RELAY_PORT}` })
start('npx', ['wrangler', 'dev', '--env', 'dev', '--port', '8787'])
await waitFor(`http://localhost:${RELAY_PORT}/events`)
await waitFor(`${WALLET}/last`)
await waitFor(`${API}/api/health`)
step('servers up')

const hex = (b) => Buffer.from(b).toString('hex')

// ─── Nostr login (NIP-07 style signed auth event) ────────────────────────────
async function nostrLogin(sk) {
  const { json: ch } = await call('POST', '/api/auth/nostr/challenge')
  const unsigned = {
    pubkey: hex(schnorr.getPublicKey(sk)),
    created_at: Math.floor(Date.now() / 1000),
    kind: 22242,
    tags: [['challenge', ch.challenge], ['relay', API]],
    content: '',
  }
  const id = createHash('sha256')
    .update(JSON.stringify([0, unsigned.pubkey, unsigned.created_at, unsigned.kind, unsigned.tags, unsigned.content]))
    .digest('hex')
  const event = { ...unsigned, id, sig: hex(schnorr.sign(Buffer.from(id, 'hex'), sk)) }
  return { event, res: await call('POST', '/api/auth/nostr', { body: { event } }) }
}
const nostrSk = schnorr.utils.randomSecretKey()
const first = await nostrLogin(nostrSk)
assert.equal(first.res.status, 200, JSON.stringify(first.res.json))
assert.equal(first.res.json.isNew, true)
assert.equal(first.res.json.creator.handle, null)
assert.match(first.res.json.creator.npub, /^npub1/)
const token = first.res.json.token
assert.match(token, /^np_/)
const replay = await call('POST', '/api/auth/nostr', { body: { event: first.event } })
assert.equal(replay.json.error.code, 'auth_failed', 'challenge is single-use')
const again = await nostrLogin(nostrSk)
assert.equal(again.res.json.isNew, false)
assert.equal(again.res.json.creator.id, first.res.json.creator.id)
step('Nostr login: new account, replay rejected, second login same account')

// ─── LNURL-auth (we act as the wallet) ───────────────────────────────────────
const lnStart = await call('POST', '/api/auth/lnurl')
assert.match(lnStart.json.lnurl, /^lnurl1/)
const poll = () => call('GET', `/api/auth/lnurl/${lnStart.json.k1}`, { headers: { 'x-poll-token': lnStart.json.pollToken } })
assert.equal((await poll()).json.status, 'pending')
assert.equal(
  (await call('GET', `/api/auth/lnurl/${lnStart.json.k1}`, { headers: { 'x-poll-token': 'ab'.repeat(32) } })).json.status,
  'expired',
  'wrong poll token sees nothing',
)
const walletSk = secp256k1.utils.randomSecretKey()
const linkingKey = hex(secp256k1.getPublicKey(walletSk, true))
const k1sig = hex(secp256k1.sign(Buffer.from(lnStart.json.k1, 'hex'), walletSk, { prehash: false, format: 'der' }))
const badCb = await call('GET', `/api/auth/lnurl/callback?tag=login&k1=${lnStart.json.k1}&sig=${k1sig}&key=${hex(secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true))}`)
assert.equal(badCb.json.status, 'ERROR')
const cb = await call('GET', `/api/auth/lnurl/callback?tag=login&k1=${lnStart.json.k1}&sig=${k1sig}&key=${linkingKey}`)
assert.deepEqual(cb.json, { status: 'OK' })
const done = await poll()
assert.equal(done.json.status, 'ok', JSON.stringify(done.json))
assert.equal(done.json.isNew, true)
assert.equal(done.json.creator.logins.lnurl, true)
assert.equal((await poll()).json.status, 'expired', 'claimed once')
const lnToken = done.json.token
assert.equal((await call('POST', '/api/auth/logout', { token: lnToken })).status, 204)
assert.equal((await call('GET', '/api/me', { token: lnToken })).status, 401)
step('LNURL-auth: QR → wallet callback → poll → session, logout revokes')

// ─── Onboarding ──────────────────────────────────────────────────────────────
assert.equal((await call('GET', '/api/me/projects', { token })).json.error.code, 'onboarding_required')
const half = await call('PATCH', '/api/me', { token, body: { handle: 'alice' } })
assert.equal(half.status, 422, 'handle and displayName required together')
const onboard = await call('PATCH', '/api/me', {
  token,
  body: { handle: 'alice', displayName: 'Alice', lightningAddress: `alice@localhost:${WALLET_PORT}` },
})
assert.equal(onboard.status, 200, JSON.stringify(onboard.json))
assert.equal(onboard.json.handle, 'alice')
assert.equal(onboard.json.lightningAddress, `alice@localhost:${WALLET_PORT}`)
assert.equal((await call('PATCH', '/api/me', { token, body: { npub: 'npub1nope' } })).status, 422)
step('onboarding + LUD-21 probe')

const legacy = await call('PATCH', '/api/me', { token, body: { lightningAddress: `legacy@localhost:${WALLET_PORT}` } })
assert.equal(legacy.status, 422)
assert.equal(legacy.json.error.code, 'lnurl_verify_unsupported')
step('wallet without LUD-21 rejected')

assert.equal((await call('GET', '/api/me')).status, 401)
// Second account can't take the same handle.
const bob = await nostrLogin(schnorr.utils.randomSecretKey())
const taken = await call('PATCH', '/api/me', { token: bob.res.json.token, body: { handle: 'alice', displayName: 'Bob' } })
assert.equal(taken.status, 409)
const invalid = await call('PATCH', '/api/me', { token: bob.res.json.token, body: { handle: 'A!', displayName: '' } })
assert.equal(invalid.status, 422)
assert.equal(invalid.json.error.code, 'validation_failed')
step('auth / conflict / validation errors')

const created = await call('POST', '/api/projects', {
  token,
  body: {
    slug: 'water-well',
    title: 'Water well <for> "village"',
    summary: 'Clean water for 200 families',
    goalSats: 1_000_000,
    category: 'community',
    milestones: [{ sats: 300_000, label: 'Drilling' }, { sats: 1_000_000, label: 'Pump + tank' }],
    endsAt: Date.now() + 30 * 86_400_000,
  },
})
assert.equal(created.status, 201, JSON.stringify(created.json))
const projectId = created.json.id
assert.equal(created.json.category, 'community')
assert.equal(created.json.milestones.length, 2)
const unsorted = await call('PATCH', `/api/projects/${projectId}`, {
  token,
  body: { milestones: [{ sats: 5, label: 'b' }, { sats: 1, label: 'a' }] },
})
assert.equal(unsorted.status, 422)
assert.equal((await call('PATCH', `/api/projects/${projectId}`, { token, body: { endsAt: Date.now() - 1000 } })).status, 422)
assert.equal((await call('PATCH', `/api/projects/${projectId}`, { token, body: { summary: 'x'.repeat(141) } })).status, 422)
assert.equal((await call('GET', '/api/p/water-well')).status, 404, 'drafts are not public')
const published = await call('PATCH', `/api/projects/${projectId}`, { token, body: { status: 'active' } })
assert.equal(published.json.status, 'active')
assert.ok(published.json.publishedAt)
assert.equal((await call('PATCH', `/api/projects/${projectId}`, { token, body: { slug: 'other' } })).status, 409)
step('project create / publish / slug lock')

const png = Uint8Array.from(
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'),
)
const cover = await call('PUT', `/api/projects/${projectId}/cover`, { token, body: png, headers: { 'content-type': 'image/png' } })
assert.equal(cover.status, 200, JSON.stringify(cover.json))
const media = await fetch(cover.json.coverUrl)
assert.equal(media.status, 200)
assert.equal(media.headers.get('content-type'), 'image/png')
assert.equal((await media.arrayBuffer()).byteLength, png.byteLength)
const inline = await call('POST', `/api/projects/${projectId}/images`, { token, body: png, headers: { 'content-type': 'image/png' } })
assert.equal(inline.status, 201, JSON.stringify(inline.json))
assert.match(inline.json.url, /\/media\/images\//)
assert.equal((await fetch(inline.json.url)).status, 200)
const cur = await call('GET', `/api/projects/${projectId}`, { token })
assert.equal(cur.json.coverUrl, cover.json.coverUrl, 'inline image does not touch the cover')
assert.equal(
  (await call('POST', `/api/projects/${projectId}/images`, { token, body: png, headers: { 'content-type': 'image/svg+xml' } })).status,
  415,
)
step('cover + inline image upload to R2 + /media')

const html = await (await fetch(`${API}/p/water-well`)).text()
assert.match(html, /<title>Water well &#60;for&#62; &#34;village&#34; · ล้นหลาม \(dev\)<\/title>/)
assert.match(html, /<meta property="og:image" content="http:\/\/localhost:8787\/media\/covers\//)
assert.match(html, /<meta property="og:description" content="Clean water for 200 families">/)
assert.equal((await fetch(`${API}/p/nope`)).status, 404)
step('SEO meta injection on /p/:slug')

const tooSmall = await call('POST', '/api/p/water-well/invoices', { body: { amountSats: 0 } })
assert.equal(tooSmall.status, 422)

const inv = await call('POST', '/api/p/water-well/invoices', {
  body: { amountSats: 21, supporterName: 'Bob', comment: 'good luck!' },
})
assert.equal(inv.status, 201, JSON.stringify(inv.json))
assert.equal(inv.json.status, 'pending')
assert.equal(inv.json.amountSats, 21)
assert.match(inv.json.bolt11, /^lnbc210n1/)
assert.equal(inv.json.confirm, undefined, 'payment confirmation details must not leak')
const walletLast = await (await fetch(`${WALLET}/last`)).json()
assert.equal(walletLast.comment, 'good luck!')
step('invoice via LNURL-pay')

// Two sockets: a viewer, and the payer subscribed to their invoice.
const events = { viewer: [], payer: [] }
const open = (name, qs = '') =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`${API.replace('http', 'ws')}/api/p/water-well/ws${qs}`)
    ws.onmessage = (e) => events[name].push(e.data === 'pong' ? 'pong' : JSON.parse(e.data))
    ws.onopen = () => resolve(ws)
    ws.onerror = reject
  })
const viewer = await open('viewer')
const payer = await open('payer', `?invoice=${inv.json.id}`)
viewer.send('ping')
await sleep(300)
assert.equal(events.viewer[0]?.type, 'hello')
assert.ok(events.viewer.includes('pong'))
step('WebSocket hello + auto ping/pong')

await fetch(`${WALLET}/pay/${walletLast.paymentHash}`, { method: 'POST' })
const t0 = Date.now()
while (!events.payer.some((m) => m.type === 'invoice') && Date.now() - t0 < 15_000) await sleep(200)
const paidEvt = events.viewer.find((m) => m.type === 'payment')
assert.ok(paidEvt, 'viewer got payment event')
assert.deepEqual(paidEvt.stats, { raisedSats: 21, supporterCount: 1 })
assert.equal(paidEvt.supporter.name, 'Bob')
assert.deepEqual(events.payer.find((m) => m.type === 'invoice'), { type: 'invoice', invoiceId: inv.json.id, status: 'paid' })
assert.ok(!events.viewer.some((m) => m.type === 'invoice'), 'invoice events go only to the subscribed socket')
step(`payment detected by DO alarm in ${Date.now() - t0}ms, broadcast over WS`)

const status = await call('GET', `/api/invoices/${inv.json.id}`)
assert.equal(status.json.status, 'paid')
const project = await call('GET', '/api/p/water-well')
assert.equal(project.json.raisedSats, 21)
assert.equal(project.json.supporterCount, 1)
assert.equal(project.json.supporters.supporters[0].comment, 'good luck!', 'first supporter page embedded')
assert.equal(project.json.leaders[0].amountSats, 21, 'leaderboard embedded')
const supporters = await call('GET', '/api/p/water-well/supporters?limit=1')
assert.equal(supporters.json.supporters.length, 1)
assert.equal(supporters.json.supporters[0].comment, 'good luck!')
assert.equal(supporters.json.nextCursor, null)
step('D1 state: invoice paid, totals + supporter feed updated')

// A second, anonymous payment without a comment for stats/search.
const inv2 = await call('POST', '/api/p/water-well/invoices', { body: { amountSats: 1000 } })
await fetch(`${WALLET}/pay/${(await (await fetch(`${WALLET}/last`)).json()).paymentHash}`, { method: 'POST' })
for (let i = 0; i < 75 && (await call('GET', `/api/invoices/${inv2.json.id}`)).json.status !== 'paid'; i++) await sleep(200)

const week = await call('GET', `/api/projects/${projectId}/stats?range=7d&tz=420`, { token })
assert.equal(week.status, 200, JSON.stringify(week.json))
assert.equal(week.json.totalSats, 1021)
assert.equal(week.json.backers, 2)
assert.equal(week.json.anonymous, 1)
assert.equal(week.json.avgSats, 510)
assert.deepEqual(week.json.previous, { totalSats: 0, backers: 0 })
assert.equal(week.json.buckets.length, 14)
assert.equal(week.json.buckets.at(-1).sats, 1021, 'recent payments land in the last bucket')
assert.deepEqual(week.json.allTime, { raisedSats: 1021, backers: 2, anonymous: 1, goalSats: 1_000_000, rewardsToSend: 0 })
const today = await call('GET', `/api/projects/${projectId}/stats?range=today&tz=420`, { token })
assert.equal(today.json.totalSats, 1021)
const all = await call('GET', `/api/projects/${projectId}/stats?range=all`, { token })
assert.equal(all.json.previous, null)
assert.equal(all.json.buckets.reduce((a, b) => a + b.sats, 0), 1021)
assert.equal((await call('GET', `/api/projects/${projectId}/stats?range=1y`, { token })).status, 400)
step('owner stats: range totals, anonymous, buckets, previous window')

const search = await call('GET', `/api/projects/${projectId}/supporters?q=bo`, { token })
assert.deepEqual(search.json.supporters.map((s) => s.name), ['Bob'])
const withMsg = await call('GET', `/api/projects/${projectId}/supporters?filter=message`, { token })
assert.equal(withMsg.json.supporters.length, 1)
assert.equal((await call('GET', `/api/projects/${projectId}/supporters?q=%25`, { token })).json.supporters.length, 0, 'LIKE wildcards escaped')
const csvRes = await fetch(`${API}/api/projects/${projectId}/supporters?format=csv`, { headers: { authorization: `Bearer ${token}` } })
assert.match(csvRes.headers.get('content-type'), /text\/csv/)
const csv = (await csvRes.text()).trim().split('\r\n')
assert.equal(csv[0], 'paid_at,name,amount_sats,comment,reward,contact,reward_sent_at')
assert.equal(csv.length, 3)
assert.match(csv[2], /,Bob,21,good luck!,,,$/)
assert.equal((await call('GET', `/api/projects/${projectId}/supporters`, { token: bob.res.json.token })).status, 403, 'not onboarded')
step('owner supporters: search, filter, CSV')

// Published goal can't drop below what's raised.
const lower = await call('PATCH', `/api/projects/${projectId}`, { token, body: { goalSats: 500 } })
assert.equal(lower.json.error.code, 'goal_below_raised')
assert.equal((await call('PATCH', `/api/projects/${projectId}`, { token, body: { goalSats: 2000 } })).status, 200)
step('goal lock after publishing')

// Past the end date, invoices are refused (set directly: the API won't accept a past endsAt).
execSync(`npx wrangler d1 execute nampu --local --env dev --command "UPDATE projects SET ends_at = 1 WHERE id = '${projectId}'"`, { stdio: 'ignore' })
const ended = await call('POST', '/api/p/water-well/invoices', { body: { amountSats: 5 } })
assert.equal(ended.json.error.code, 'project_not_active')
execSync(`npx wrangler d1 execute nampu --local --env dev --command "UPDATE projects SET ends_at = NULL WHERE id = '${projectId}'"`, { stdio: 'ignore' })
step('invoices refused after endsAt')

// Closed projects stay visible but stop taking payments.
await call('PATCH', `/api/projects/${projectId}`, { token, body: { status: 'closed' } })
const closed = await call('POST', '/api/p/water-well/invoices', { body: { amountSats: 5 } })
assert.equal(closed.json.error.code, 'project_not_active')
step('closed project rejects invoices')

// ─── Discover list + leaderboard ──────────────────────────────────────────────
{
  const DAY = 86_400_000
  const sql = (q) => execSync(`npx wrangler d1 execute nampu --local --env dev --command "${q}"`, { stdio: 'ignore' })
  const mk = async (slug, body) => {
    const r = await call('POST', '/api/projects', { token, body: { slug, ...body } })
    assert.equal(r.status, 201, JSON.stringify(r.json))
    return r.json.id
  }
  const publish = async (id) => assert.equal((await call('PATCH', `/api/projects/${id}`, { token, body: { status: 'active' } })).status, 200)
  // Create + pay invoices, then wait for the DO to settle all of them.
  const payAll = async (slug, amounts) => {
    const ids = []
    for (const amountSats of amounts) {
      const inv = await call('POST', `/api/p/${slug}/invoices`, { body: { amountSats, supporterName: `s${amountSats}` } })
      assert.equal(inv.status, 201, JSON.stringify(inv.json))
      await fetch(`${WALLET}/pay/${(await (await fetch(`${WALLET}/last`)).json()).paymentHash}`, { method: 'POST' })
      ids.push(inv.json.id)
    }
    const t0 = Date.now()
    for (const id of ids) {
      while ((await call('GET', `/api/invoices/${id}`)).json.status !== 'paid') {
        assert.ok(Date.now() - t0 < 30_000, 'payments settle')
        await sleep(300)
      }
    }
  }

  const a = await mk('disc-a', { title: 'Kids library', summary: 'Books for kids', category: 'edu', goalSats: 400, endsAt: Date.now() + 10 * DAY })
  await publish(a)
  const b = await mk('disc-b', { title: 'Village node', summary: 'Solar powered full node', category: 'tech', goalSats: 100, endsAt: Date.now() + 2 * DAY })
  await publish(b)
  const cId = await mk('disc-c', { title: 'Mural', summary: 'Paint the market wall', category: 'art' })
  await publish(cId)
  await mk('disc-draft', { title: 'Draft only', category: 'edu' })
  const e = await mk('disc-ended', { title: 'Ended one', category: 'edu', endsAt: Date.now() + DAY })
  await publish(e)
  await payAll('disc-a', [300, 200, 50])
  await payAll('disc-b', [100])
  await payAll('disc-c', [700])
  sql(`UPDATE invoices SET paid_at = ${Date.now() - 8 * DAY} WHERE project_id = '${cId}'`) // outside the 7-day window
  sql(`UPDATE projects SET ends_at = 1 WHERE id = '${e}'`)

  const list = async (qs) => {
    const r = await call('GET', `/api/projects${qs}`) // no token: public
    assert.equal(r.status, 200, JSON.stringify(r.json))
    return r
  }
  const slugs = (r) => r.json.projects.map((p) => p.slug)

  const trending = await list('')
  assert.deepEqual(slugs(trending), ['disc-a', 'disc-b', 'disc-c'], 'trending = week sats; draft, ended, closed hidden')
  assert.equal(trending.headers.get('cache-control'), 'public, max-age=30')
  const byslug = Object.fromEntries(trending.json.projects.map((p) => [p.slug, p]))
  assert.equal(byslug['disc-a'].weekSats, 550)
  assert.equal(byslug['disc-b'].weekSats, 100)
  assert.equal(byslug['disc-c'].weekSats, 0)
  assert.equal(byslug['disc-c'].raisedSats, 700)
  assert.equal(byslug['disc-a'].body, undefined, 'summaries omit body')
  assert.equal(byslug['disc-a'].creator.handle, 'alice')
  assert.deepEqual(slugs(await list('?sort=new')), ['disc-c', 'disc-b', 'disc-a'])
  assert.deepEqual(slugs(await list('?sort=ending')), ['disc-b', 'disc-a', 'disc-c'])
  assert.deepEqual(slugs(await list('?sort=funded')), ['disc-a', 'disc-b', 'disc-c'])
  assert.deepEqual(slugs(await list('?category=tech')), ['disc-b'])
  assert.deepEqual(slugs(await list('?q=SOLAR')), ['disc-b'])
  assert.deepEqual(slugs(await list('?q=%25')), [], '% is literal')
  const p1 = await list('?sort=new&limit=2')
  assert.deepEqual(slugs(p1), ['disc-c', 'disc-b'])
  assert.ok(p1.json.nextCursor)
  const p2 = await list(`?sort=new&limit=2&cursor=${p1.json.nextCursor}`)
  assert.deepEqual(slugs(p2), ['disc-a'])
  assert.equal(p2.json.nextCursor, null)
  assert.equal((await call('GET', '/api/projects?cursor=!!')).status, 400)
  assert.equal((await call('GET', '/api/projects?category=food')).status, 422)
  assert.equal((await call('GET', '/api/projects?sort=random')).status, 422)
  assert.equal((await call('POST', '/api/projects', { body: { slug: 'nope', title: 'x' } })).status, 401, 'owner routes still need auth')
  assert.equal((await call('GET', `/api/projects/${a}`, { token })).status, 200, 'owner GET still works')
  step('discover: sorts, weekSats, category, q, paging, visibility')

  const lb = await call('GET', '/api/p/disc-a/leaderboard?limit=2')
  assert.deepEqual(lb.json.leaders.map((l) => l.amountSats), [300, 200])
  assert.equal(lb.json.leaders[0].name, 's300')
  assert.equal(lb.headers.get('cache-control'), 'public, max-age=15')
  assert.equal((await call('GET', '/api/p/disc-a/leaderboard')).json.leaders.length, 3)
  assert.deepEqual((await call('GET', '/api/p/disc-a')).json.leaders.map((l) => l.amountSats), [300, 200, 50], 'embedded leaderboard')
  assert.equal((await call('GET', '/api/p/disc-draft/leaderboard')).status, 404)
  step('leaderboard: largest payments first, limit')
}

// ─── Sprinkle: one payment to the platform wallet (mock NWC), split across random projects ───
{
  const cfg = (await call('GET', '/api/sprinkles/config')).json
  assert.equal(cfg.enabled, true)
  assert.ok(cfg.eligibleProjects >= 2, `need 2 eligible projects, have ${cfg.eligibleProjects}`)
  const tooSmall = await call('POST', '/api/sprinkles', { body: { amountSats: 21, projectCount: 2 } })
  assert.equal(tooSmall.status, 422)
  assert.equal(tooSmall.json.error.code, 'amount_out_of_range')
  if (cfg.eligibleProjects < 10) {
    const tooMany = await call('POST', '/api/sprinkles', { body: { amountSats: 21_000, projectCount: cfg.eligibleProjects + 1 } })
    assert.equal(tooMany.json.error.code, 'not_enough_projects')
  }

  // Creates a sprinkle, arms the given wallet faults, pays it, and waits until it's done.
  const sprinkle = async (faults, body) => {
    const created = await call('POST', '/api/sprinkles', { body })
    assert.equal(created.status, 201, JSON.stringify(created.json))
    assert.equal(created.json.status, 'pending')
    const nwcInvoice = await (await fetch(`${WALLET}/nwc/last`)).json()
    assert.equal(nwcInvoice.pr, created.json.bolt11)
    for (const f of faults) await fetch(`${WALLET}/nwc/${f}`, { method: 'POST' })
    await fetch(`${WALLET}/pay/${nwcInvoice.paymentHash}`, { method: 'POST' })
    let s
    const t0 = Date.now()
    for (;;) {
      s = (await call('GET', `/api/sprinkles/${created.json.id}`)).json
      if (s.status === 'done' || Date.now() - t0 > 45_000) break
      await sleep(250)
    }
    assert.equal(s.status, 'done', JSON.stringify(s))
    assert.equal(s.payouts.length, body.projectCount, JSON.stringify(s.payouts))
    assert.ok(s.payouts.every((p) => p.status === 'paid' && p.amountSats === s.perProjectSats), JSON.stringify(s.payouts))
    return { s, ms: Date.now() - t0 }
  }

  // Happy path, timed: payouts go out concurrently.
  const fast = await sprinkle([], { amountSats: 1000, projectCount: 2, supporterName: 'Sprinkler', comment: 'sprinkle!' })
  assert.equal(fast.s.perProjectSats, 490)
  assert.ok(fast.ms < 8000, `sprinkle took ${fast.ms}ms`)
  // Each payout lands as an ordinary supporter payment on its project.
  for (const p of fast.s.payouts) {
    let found = null
    for (let i = 0; i < 40 && !found; i++) {
      found = (await call('GET', `/api/p/${p.slug}/supporters`)).json.supporters.find((x) => x.name === 'Sprinkler' && x.amountSats === 490)
      if (!found) await sleep(500)
    }
    assert.ok(found, `payout to ${p.slug} not visible as a supporter`)
    assert.equal(found.comment, 'sprinkle!')
  }
  step(`sprinkle: NWC invoice → paid → split across 2 random projects in ${fast.ms}ms, each a supporter payment`)

  // No route: the payout is retried with a fresh invoice.
  const noRoute = await sprinkle(['fail-next'], { amountSats: 500, projectCount: 2 })
  const payments = await (await fetch(`${WALLET}/nwc/payments`)).json()
  assert.ok(payments.some((p) => !p.ok && /no route/.test(p.error)), 'expected the simulated failure')
  // Relay drops the socket after paying: lookup_invoice on a new connection finds it settled, quickly.
  const dropped = await sprinkle(['drop-next'], { amountSats: 500, projectCount: 2 })
  assert.ok(dropped.ms < 10_000, `recovery from a dropped relay took ${dropped.ms}ms`)
  step(`sprinkle: failed payout retried (${noRoute.ms}ms), dropped relay answer recovered (${dropped.ms}ms)`)

  // excludeFunded: only projects still short of their goal (or without one) get picked.
  {
    const c = (await call('GET', '/api/sprinkles/config')).json
    assert.ok(c.eligibleUnfunded >= 1 && c.eligibleUnfunded <= c.eligibleProjects, JSON.stringify(c))
    if (c.eligibleUnfunded < c.eligibleProjects && c.eligibleUnfunded < 10) {
      const tooMany = await call('POST', '/api/sprinkles', { body: { amountSats: 21_000, projectCount: c.eligibleUnfunded + 1, excludeFunded: true } })
      assert.equal(tooMany.json.error.code, 'not_enough_projects')
    }
    const n = Math.min(c.eligibleUnfunded, 3)
    const { s } = await sprinkle([], { amountSats: 1000, projectCount: n, excludeFunded: true })
    assert.equal(s.excludeFunded, true)
    for (const p of s.payouts) {
      const proj = (await call('GET', `/api/p/${p.slug}`)).json
      // Before this payout it was below the goal.
      assert.ok(proj.goalSats === null || proj.raisedSats - p.amountSats < proj.goalSats, `${p.slug} was already funded`)
    }
    step(`sprinkle: excludeFunded picks only projects short of their goal (${c.eligibleUnfunded}/${c.eligibleProjects} eligible)`)
  }

  // Platform wallet can't pay (balance): wait and retry without burning the project's attempts.
  const broke = await sprinkle(['fail-next?code=INSUFFICIENT_BALANCE'], { amountSats: 300, projectCount: 1 })
  assert.ok(broke.ms >= 9000, `expected a ~10s backoff, took ${broke.ms}ms`)
  step(`sprinkle: wallet out of balance → backed off, then paid (${broke.ms}ms)`)
}

// ─── Monthly: a sprinkle every month, paid from the supporter's own wallet (NWC) ───
{
  // The mock wallet's connection doubles as the supporter's wallet: it can pay the platform's invoices.
  const MOCK_NWC = 'nostr+walletconnect://ebdda12636f35f00fe588fbcf77fa6f763ea4a88eaa1fcd6d51fc31d4fd334d5?relay=ws://localhost:8791&secret=a5dc994f93583db22acc96d86081ae48061d293f0aafd12d3692c5ab5aa5b3ad'
  const cfg = (await call('GET', '/api/monthly/config')).json
  assert.deepEqual({ enabled: cfg.enabled, autoPay: cfg.autoPay, email: cfg.email }, { enabled: true, autoPay: true, email: true })
  const eligible = (await call('GET', '/api/sprinkles/config')).json.eligibleProjects

  // Any account can subscribe: no creator onboarding needed.
  const fan = (await nostrLogin(schnorr.utils.randomSecretKey())).res.json.token
  assert.equal((await call('GET', '/api/monthly')).status, 401)
  assert.deepEqual((await call('GET', '/api/monthly', { token: fan })).json, { plan: null, cycles: [] })
  const put = (token, body) => call('PUT', '/api/monthly', { token, body })
  const base = { amountSats: 1000, projectsMin: 1, projectsMax: 3 }
  assert.equal((await put(fan, { ...base, projectsMin: 3, projectsMax: 2 })).status, 422)
  assert.equal((await put(fan, { ...base, amountSats: 100, projectsMin: 5, projectsMax: 5 })).json.error.code, 'amount_out_of_range')
  assert.equal((await put(fan, { ...base, nwcUrl: 'nostr+walletconnect://nope' })).json.error.code, 'nwc_invalid')
  assert.equal((await put(fan, { ...base, email: 'not-an-email' })).status, 422)
  assert.equal((await call('GET', '/api/monthly', { token: fan })).json.plan, null, 'rejected PUTs create nothing')

  const waitCycle = async (token, until) => {
    const t0 = Date.now()
    for (;;) {
      const m = (await call('GET', '/api/monthly', { token })).json
      if (m.cycles[0] && until(m.cycles[0])) return { m, ms: Date.now() - t0 }
      if (Date.now() - t0 > 45_000) throw new Error(`monthly cycle stuck: ${JSON.stringify(m.cycles)}`)
      await sleep(300)
    }
  }
  const sprinkleDone = async (id) => {
    for (let i = 0; i < 150; i++) {
      const s = (await call('GET', `/api/sprinkles/${id}`)).json
      if (s.status === 'done') return s
      await sleep(300)
    }
    throw new Error(`sprinkle ${id} not done`)
  }

  // Happy path: the first month is charged right away from the connected wallet.
  const created = await put(fan, { ...base, projectsMin: 2, tipPercent: 10, excludeFunded: false, supporterName: 'Monthly fan', comment: 'every month!', nwcUrl: MOCK_NWC, email: 'Fan@Example.com' })
  assert.equal(created.status, 200, JSON.stringify(created.json))
  assert.equal(created.json.plan.wallet, 'localhost:8791')
  assert.equal(created.json.plan.email, 'fan@example.com')
  assert.equal(created.json.plan.emailVerified, false)
  assert.ok(created.json.plan.nextChargeAt > Date.now() + 27 * 86_400_000, 'next charge about a month away')
  assert.equal(created.json.cycles.length, 1)
  const { m: paidM, ms } = await waitCycle(fan, (c) => c.status === 'paid')
  const s = await sprinkleDone(paidM.cycles[0].sprinkleId)
  assert.equal(s.amountSats, 1000)
  assert.ok(s.payouts.length >= 2 && s.payouts.length <= Math.min(3, eligible), `${s.payouts.length} projects`)
  // 1000 − 2% fee reserve − 10% for Lonlaam = 880, split at random.
  assert.equal(s.payouts.reduce((a, p) => a + p.amountSats, 0), 880)
  assert.ok(s.payouts.every((p) => p.status === 'paid' && p.amountSats >= 21), JSON.stringify(s.payouts))
  // The 10% (100 sats) is forwarded to PLATFORM_ADDRESS (lonlaam@localhost in env.dev) after the projects.
  let forwarded = []
  for (let i = 0; i < 40 && !forwarded.some((x) => x.settled); i++) {
    forwarded = await (await fetch(`${WALLET}/invoices/lonlaam`)).json()
    if (!forwarded.some((x) => x.settled)) await sleep(250)
  }
  const share = forwarded.filter((x) => x.settled)
  assert.equal(share.length, 1, JSON.stringify(forwarded))
  assert.equal(share[0].amountMsat, 100_000)
  assert.match(share[0].comment, new RegExp(s.id))
  step(`monthly: plan created → first month paid from the supporter's NWC in ${ms}ms, 880 sats split across ${s.payouts.length} random projects, 100 forwarded to Lonlaam`)

  // Email: a verification link first; only a verified address is used.
  const mail = await (await fetch(`${WALLET}/email/last`)).json()
  assert.deepEqual(mail.to, ['fan@example.com'])
  assert.equal(mail.authorization, 'Bearer mock')
  const link = /https?:\/\/\S+\/api\/monthly\/email\/verify\?token=[0-9a-f]{64}/.exec(mail.text)?.[0]
  assert.ok(link, mail.text)
  const bad = await fetch(link.replace(/token=\w+/, `token=${'0'.repeat(64)}`), { redirect: 'manual' })
  assert.equal(bad.headers.get('location'), '/monthly?email=invalid')
  const good = await fetch(link, { redirect: 'manual' })
  assert.equal(good.status, 302)
  assert.equal(good.headers.get('location'), '/monthly?email=verified')
  assert.equal((await fetch(link, { redirect: 'manual' })).headers.get('location'), '/monthly?email=invalid', 'single use')
  const after = (await call('GET', '/api/monthly', { token: fan })).json.plan
  assert.equal(after.emailVerified, true)
  // Same address again keeps it verified; disconnecting the wallet keeps the plan.
  const edit = await put(fan, { ...base, amountSats: 2100, email: 'fan@example.com', nwcUrl: null })
  assert.equal(edit.json.plan.emailVerified, true)
  assert.equal(edit.json.plan.wallet, null)
  assert.equal(edit.json.plan.amountSats, 2100)
  assert.equal(edit.json.cycles.length, 1, 'editing does not charge again')
  step('monthly: email verification link (single use), edits keep the verified address')

  // Fallback: the wallet refuses (revoked) → the month waits for a manual payment, with one email.
  const fan2 = (await nostrLogin(schnorr.utils.randomSecretKey())).res.json.token
  const paused = await put(fan2, { ...base, status: 'paused', nwcUrl: MOCK_NWC, email: 'fan2@example.com' })
  assert.equal(paused.json.cycles.length, 0, 'created paused: nothing charged')
  const link2 = /https?:\/\/\S+token=[0-9a-f]{64}/.exec((await (await fetch(`${WALLET}/email/last`)).json()).text)[0]
  await fetch(link2, { redirect: 'manual' })
  await fetch(`${WALLET}/nwc/fail-next?code=UNAUTHORIZED`, { method: 'POST' })
  const resumed = await put(fan2, { ...base, status: 'active' })
  assert.equal(resumed.json.cycles.length, 1, 'resuming charges the due month now')
  const { m: needs } = await waitCycle(fan2, (c) => c.status !== 'charging')
  const cycle = needs.cycles[0]
  assert.equal(cycle.status, 'needs_payment', JSON.stringify(cycle))
  assert.equal(cycle.reason, 'wallet_revoked')
  let notice
  for (let i = 0; i < 20 && !notice; i++) {
    const last = await (await fetch(`${WALLET}/email/last`)).json()
    if (last.to[0] === 'fan2@example.com' && !/verify/.test(last.text)) notice = last
    else await sleep(250)
  }
  assert.ok(notice, 'expected a needs-payment email')
  assert.match(notice.text, /\/monthly/)

  // Paying by hand: a fresh invoice for the month (the auto one expired unpaid or is reused).
  const pay = await call('POST', `/api/monthly/cycles/${cycle.id}/pay`, { token: fan2 })
  assert.ok(pay.status === 201 || pay.status === 200, JSON.stringify(pay.json))
  assert.equal(pay.json.status, 'pending')
  assert.equal(pay.json.amountSats, 1000)
  const again = await call('POST', `/api/monthly/cycles/${cycle.id}/pay`, { token: fan2 })
  assert.equal(again.json.id, pay.json.id, 'same invoice while it is still valid')
  assert.equal((await call('POST', `/api/monthly/cycles/${cycle.id}/pay`, { token: fan })).status, 404, "not someone else's month")
  const hash = (await (await fetch(`${WALLET}/nwc/last`)).json()).paymentHash
  await fetch(`${WALLET}/pay/${hash}`, { method: 'POST' })
  await waitCycle(fan2, (c) => c.status === 'paid')
  await sprinkleDone(pay.json.id)
  step('monthly: revoked wallet → needs_payment + email → paid by hand → distributed')

  // No wallet at all: every month is paid by hand.
  const fan3 = (await nostrLogin(schnorr.utils.randomSecretKey())).res.json.token
  await put(fan3, base)
  const { m: manual } = await waitCycle(fan3, (c) => c.status !== 'charging')
  assert.equal(manual.cycles[0].status, 'needs_payment')
  assert.equal(manual.cycles[0].reason, 'no_wallet')

  // The cron runs cleanly (nothing due yet), and cancelling forgets the plan.
  // Cron: make the first fan's plan (2,100 sats, wallet disconnected above) due, then run it.
  execSync(`npx wrangler d1 execute nampu --local --env dev --command "UPDATE monthly_plans SET next_charge_at = ${Date.now() - 1000} WHERE amount_msat = 2100000"`, { stdio: 'ignore' })
  assert.equal((await fetch(`${API}/cdn-cgi/local/scheduled?cron=*/15+*+*+*+*`)).status, 200)
  const { m: cronM } = await waitCycle(fan, (c) => c.amountSats === 2100 && c.status !== 'charging')
  assert.equal(cronM.cycles.length, 2, 'cron started one new month')
  assert.equal(cronM.cycles[0].reason, 'no_wallet')
  assert.ok(cronM.plan.nextChargeAt > Date.now(), 'next charge moved to the future')
  assert.equal((await call('DELETE', '/api/monthly', { token: fan3 })).status, 204)
  assert.deepEqual((await call('GET', '/api/monthly', { token: fan3 })).json, { plan: null, cycles: [] })
  step('monthly: no wallet → paid by hand; cron starts a due month; cancel removes the plan')
}

// ─── Zap receipts: a creator wallet without LUD-21, like Wallet of Satoshi ────
{
  const { res } = await nostrLogin(schnorr.utils.randomSecretKey())
  const zt = res.json.token
  const me = await call('PATCH', '/api/me', { token: zt, body: { handle: 'zara', displayName: 'Zara', lightningAddress: `zap@localhost:${WALLET_PORT}` } })
  assert.equal(me.status, 200, JSON.stringify(me.json))
  const created = await call('POST', '/api/projects', { token: zt, body: { slug: 'zap-well', title: 'Zap well', summary: 'Paid to a wallet without LUD-21', goalSats: 100_000 } })
  assert.equal(created.status, 201, JSON.stringify(created.json))
  assert.equal((await call('PATCH', `/api/projects/${created.json.id}`, { token: zt, body: { status: 'active' } })).status, 200)
  step('zap: address without LUD-21 accepted, its probe invoice commits to our zap request')

  const issue = async (body) => {
    const inv = await call('POST', '/api/p/zap-well/invoices', { body })
    assert.equal(inv.status, 201, JSON.stringify(inv.json))
    const issued = (await (await fetch(`${WALLET}/invoices/zap`)).json()).find((i) => i.pr === inv.json.bolt11)
    assert.ok(issued?.zapRequest, 'the invoice handed out is the one issued for our zap request')
    return { id: inv.json.id, ...issued }
  }
  const statusOf = async (id) => (await call('GET', `/api/invoices/${id}`)).json.status
  const waitPaid = async (id) => {
    const t0 = Date.now()
    while ((await statusOf(id)) !== 'paid') {
      assert.ok(Date.now() - t0 < 15_000, `invoice ${id} counted within 15s`)
      await sleep(200)
    }
    return Date.now() - t0
  }
  const totals = async () => {
    const { json } = await call('GET', '/api/p/zap-well')
    return { raisedSats: json.raisedSats, supporterCount: json.supporterCount }
  }
  const publish = (event) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://localhost:${RELAY_PORT}`)
      ws.onopen = () => ws.send(JSON.stringify(['EVENT', event]))
      ws.onmessage = (m) => {
        ws.close()
        resolve(JSON.parse(m.data))
      }
      ws.onerror = reject
    })
  const receiptFor = (inv, sk, createdAt = Math.floor(Date.now() / 1000)) =>
    finalizeEvent(
      { kind: 9735, created_at: createdAt, content: '', tags: [['p', JSON.parse(inv.zapRequest).pubkey], ['bolt11', inv.pr], ['description', inv.zapRequest]] },
      sk,
    )

  const first = await issue({ amountSats: 21, supporterName: 'Zed', comment: 'zap zap' })
  assert.equal(JSON.parse(first.zapRequest).content, 'zap zap', 'the comment travels as the zap request content')
  await fetch(`${WALLET}/pay/${first.paymentHash}`, { method: 'POST' })
  const ms = await waitPaid(first.id)
  assert.deepEqual(await totals(), { raisedSats: 21, supporterCount: 1 })
  step(`zap: wallet receipt on the relay → counted in ${ms}ms`)

  const second = await issue({ amountSats: 34 })
  await publish(receiptFor(second, schnorr.utils.randomSecretKey()))
  await sleep(10_000)
  assert.equal(await statusOf(second.id), 'pending', 'a receipt signed by another key does not count')
  assert.deepEqual(await totals(), { raisedSats: 21, supporterCount: 1 })
  step('zap: forged receipt ignored across several alarm runs')

  const zapWalletSk = createHash('sha256').update('nampu-mock-zap-wallet').digest()
  await Promise.all([publish(receiptFor(second, zapWalletSk, Math.floor(Date.now() / 1000) - 1)), fetch(`${WALLET}/pay/${second.paymentHash}`, { method: 'POST' })])
  await waitPaid(second.id)
  await sleep(4000)
  assert.deepEqual(await totals(), { raisedSats: 55, supporterCount: 2 }, 'two valid receipts, one payment')
  const receipts = (await (await fetch(`http://localhost:${RELAY_PORT}/events`)).json()).filter((e) => e.tags.some((t) => t[0] === 'bolt11' && t[1] === second.pr))
  assert.equal(receipts.length, 3, 'forged + two genuine receipts were on the relay')
  step('zap: duplicate receipts counted once')
}

// ─── Transparency: the platform's own ledger, edited by PLATFORM_OWNERS ───────
{
  const owner = (await nostrLogin(DEV_OWNER_SK)).res.json
  assert.equal(owner.creator.id, DEV_OWNER_ID, 'dev owner seeded')
  const me = (await call('GET', '/api/me', { token: owner.token })).json
  assert.equal(me.isPlatformOwner, true)
  assert.equal((await call('GET', '/api/me', { token })).json.isPlatformOwner, false)

  const before = await call('GET', '/api/transparency')
  assert.equal(before.status, 200)
  assert.equal(before.headers.get('cache-control'), 'public, max-age=15')
  // The monthly step forwarded one 100-sat share to PLATFORM_ADDRESS.
  assert.deepEqual(before.json.sprinkleShare, { sats: 100, count: 1 })
  assert.deepEqual(before.json.projects, [], 'TRANSPARENCY_PROJECTS names nampu-dev, which does not exist yet')
  assert.deepEqual(before.json.totals, { income: 100, expense: 0, balance: 100 })

  const platformProject = await call('POST', '/api/projects', { token, body: { slug: 'nampu-dev', title: 'Nampu (dev)', summary: 'The platform itself' } })
  assert.equal(platformProject.status, 201, JSON.stringify(platformProject.json))
  assert.equal((await call('PATCH', `/api/projects/${platformProject.json.id}`, { token, body: { status: 'active' } })).status, 200)
  for (const amountSats of [21, 13]) {
    const inv = await call('POST', '/api/p/nampu-dev/invoices', { body: { amountSats } })
    assert.equal(inv.status, 201, JSON.stringify(inv.json))
    await fetch(`${WALLET}/pay/${(await (await fetch(`${WALLET}/last`)).json()).paymentHash}`, { method: 'POST' })
    for (let i = 0; i < 75 && (await call('GET', `/api/invoices/${inv.json.id}`)).json.status !== 'paid'; i++) await sleep(200)
  }
  const supported = (await call('GET', '/api/transparency')).json
  assert.deepEqual(supported.projects, [{ slug: 'nampu-dev', title: 'Nampu (dev)', sats: 34, supporters: 2 }])
  assert.deepEqual(supported.totals, { income: 134, expense: 0, balance: 134 }, 'platform project support is income')
  // --env dev fixes BTC_THB_RATE_FIXED at ฿3,450,000, so no rate is fetched.
  const rate = await call('GET', '/api/transparency/rates/2026-11-01', { token: owner.token })
  assert.deepEqual(rate.json, { date: '2026-11-01', btcThbRate: 345_000_000 })

  const entry = { direction: 'expense', category: 'infra', amount: 35_000, currency: 'THB', occurredOn: '2026-11-01', title: 'Domain' }
  assert.equal((await call('POST', '/api/transparency/entries', { body: entry })).status, 401)
  const denied = await call('POST', '/api/transparency/entries', { token, body: entry })
  assert.equal(denied.status, 403)
  assert.equal(denied.json.error.code, 'forbidden')
  assert.equal((await call('POST', '/api/transparency/entries', { token: owner.token, body: { ...entry, currency: 'USD' } })).status, 422)
  assert.equal((await call('POST', '/api/transparency/entries', { token: owner.token, body: { ...entry, amount: -1 } })).status, 422)

  const receipt = await call('POST', '/api/transparency/receipts', { token: owner.token, body: png, headers: { 'content-type': 'image/png' } })
  assert.equal(receipt.status, 201, JSON.stringify(receipt.json))
  assert.match(receipt.json.url, /\/media\/receipts\//)
  assert.equal((await fetch(receipt.json.url)).headers.get('content-type'), 'image/png')
  const created = await call('POST', '/api/transparency/entries', { token: owner.token, body: { ...entry, receiptUrl: receipt.json.url } })
  assert.equal(created.status, 201, JSON.stringify(created.json))
  assert.equal(created.json.receiptUrl, receipt.json.url)
  assert.deepEqual([created.json.btcThbRate, created.json.amountSats], [345_000_000, 10_145])
  const temp = await call('POST', '/api/transparency/entries', { token: owner.token, body: { ...entry, amount: 1_000, title: 'Typo' } })
  const edited = await call('PATCH', `/api/transparency/entries/${created.json.id}`, { token: owner.token, body: { amount: 50_000 } })
  assert.deepEqual([edited.json.amount, edited.json.amountSats], [50_000, 14_493])
  assert.equal((await call('DELETE', `/api/transparency/entries/${temp.json.id}`, { token: owner.token })).status, 204)

  const after = await call('GET', '/api/transparency', { token: owner.token })
  assert.equal(after.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(after.json.entries.map((e) => [e.id, e.amount]), [[created.json.id, 50_000]])
  assert.deepEqual(after.json.totals, { income: 134, expense: 14_493, balance: -14_359 })
  step('transparency: owner adds/edits/deletes entries with a receipt, THB converted to sats at the day rate, others 401/403, sprinkle share and platform project support counted live')
}

// Rate limiting: RL_WRITE keeps its production limit (30/min per creator) in --env dev.
{
  const { res } = await nostrLogin(schnorr.utils.randomSecretKey())
  const token = res.json.token
  const rlHandle = `rl-${Date.now() % 1e6}`
  let limited = null
  for (let i = 0; i < 40 && !limited; i++) {
    const r = await call('PATCH', '/api/me', { token, body: { handle: rlHandle, displayName: `rl ${i}` } })
    if (r.status === 429) limited = { i, r }
    else assert.equal(r.status, 200, JSON.stringify(r.json))
  }
  assert.ok(limited, 'expected a 429 within 40 writes')
  assert.ok(limited.i >= 25, `limited too early (after ${limited.i} writes)`)
  assert.equal(limited.r.json.error.code, 'rate_limited')
  assert.equal(limited.r.headers.get('retry-after'), '60')
  // Other creators have their own budget.
  const other = await nostrLogin(schnorr.utils.randomSecretKey())
  assert.equal((await call('PATCH', '/api/me', { token: other.res.json.token, body: { handle: `${rlHandle}-b`, displayName: 'fresh' } })).status, 200)
  step(`rate limit: 429 + Retry-After after ${limited.i} writes, per-creator budget`)
}

viewer.close()
payer.close()
console.log('\nall smoke checks passed')
cleanup()
process.exit(0)
