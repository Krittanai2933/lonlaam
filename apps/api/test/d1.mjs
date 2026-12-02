// Plain JS so the Worker tsconfig never needs Node's types.
import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const MIGRATIONS = new URL('../migrations/', import.meta.url)

/**
 * The slice of the D1 API drizzle-orm/d1 uses, over an in-memory node:sqlite database with every
 * migration applied, so route tests run the real SQL without the Workers runtime.
 */
export function memoryD1() {
  const db = new DatabaseSync(':memory:')
  for (const f of readdirSync(MIGRATIONS).filter((n) => n.endsWith('.sql')).sort()) {
    db.exec(readFileSync(new URL(f, MIGRATIONS), 'utf8'))
  }

  const statement = (query, params = []) => ({
    bind: (...next) => statement(query, next.map((p) => (typeof p === 'boolean' ? Number(p) : p))),
    all: async () => ({ results: db.prepare(query).all(...params), success: true, meta: {} }),
    raw: async () => {
      const s = db.prepare(query)
      s.setReturnArrays(true)
      return s.all(...params)
    },
    first: async (col) => {
      const row = db.prepare(query).get(...params)
      return row === undefined ? null : col ? row[col] : row
    },
    run: async () => {
      const r = db.prepare(query).run(...params)
      return { success: true, meta: { changes: r.changes, last_row_id: r.lastInsertRowid } }
    },
  })

  return {
    prepare: (query) => statement(query),
    batch: async (stmts) => {
      db.exec('BEGIN')
      try {
        const out = []
        for (const s of stmts) out.push(await s.all())
        db.exec('COMMIT')
        return out
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
    },
  }
}
