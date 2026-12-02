// Minimal NIP-01 relay for local zap receipts: stores every EVENT, answers REQ with the stored
// events matching its filter (ids, kinds, authors, #<tag>, since, until, limit), sends EOSE, then
// streams new matches until CLOSE. It does not check signatures, so it also plays a hostile
// relay that serves forged receipts.
//   node scripts/mock-relay.mjs            → ws://localhost:${MOCK_RELAY_PORT:-8792}
// Controls on the same port: GET /events lists stored events, DELETE /events clears them.
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { WebSocketServer } from 'ws'

export function matchesFilter(f, ev) {
  if (f.ids && !f.ids.includes(ev.id)) return false
  if (f.kinds && !f.kinds.includes(ev.kind)) return false
  if (f.authors && !f.authors.includes(ev.pubkey)) return false
  if (f.since !== undefined && ev.created_at < f.since) return false
  if (f.until !== undefined && ev.created_at > f.until) return false
  for (const [key, values] of Object.entries(f)) {
    if (key[0] !== '#' || !Array.isArray(values)) continue
    if (!ev.tags.some((t) => t[0] === key.slice(1) && values.includes(t[1]))) return false
  }
  return true
}

export function startRelay({ port = Number(process.env.MOCK_RELAY_PORT ?? 8792), log = console.log } = {}) {
  const events = []
  const subs = new Map() // ws → Map(subId → filters[])

  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/events' && req.method === 'GET') return res.end(JSON.stringify(events))
    if (req.url === '/events' && req.method === 'DELETE') {
      events.length = 0
      return res.end(JSON.stringify({ ok: true }))
    }
    res.statusCode = 404
    res.end(JSON.stringify({ error: 'not found' }))
  })

  const wss = new WebSocketServer({ server })
  wss.on('connection', (ws) => {
    subs.set(ws, new Map())
    ws.on('close', () => subs.delete(ws))
    ws.on('message', (raw) => {
      let msg
      try {
        msg = JSON.parse(String(raw))
      } catch {
        return ws.send(JSON.stringify(['NOTICE', 'invalid JSON']))
      }
      const [type, a, ...filters] = msg
      if (type === 'EVENT') {
        if (!events.some((e) => e.id === a.id)) {
          events.push(a)
          for (const [peer, m] of subs) {
            for (const [id, fs] of m) if (fs.some((f) => matchesFilter(f, a))) peer.send(JSON.stringify(['EVENT', id, a]))
          }
        }
        ws.send(JSON.stringify(['OK', a.id, true, '']))
      } else if (type === 'REQ') {
        subs.get(ws).set(a, filters)
        const hits = new Set()
        for (const f of filters) {
          const matched = events.filter((e) => matchesFilter(f, e)).sort((x, y) => y.created_at - x.created_at)
          for (const e of f.limit === undefined ? matched : matched.slice(0, f.limit)) hits.add(e)
        }
        for (const e of hits) ws.send(JSON.stringify(['EVENT', a, e]))
        ws.send(JSON.stringify(['EOSE', a]))
      } else if (type === 'CLOSE') {
        subs.get(ws).delete(a)
      }
    })
  })

  return new Promise((resolve) => {
    server.listen(port, () => {
      const { port: bound } = server.address()
      log(`[mock-relay] ws://localhost:${bound}`)
      const close = () =>
        new Promise((r) => {
          for (const c of wss.clients) c.terminate()
          server.close(() => r())
        })
      resolve({ url: `ws://localhost:${bound}`, events, close })
    })
  })
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await startRelay()
