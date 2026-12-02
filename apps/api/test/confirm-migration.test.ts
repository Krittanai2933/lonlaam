import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { migratePending } from '../src/do/pending'

const dir = new URL('../migrations/', import.meta.url)
const migrations = readdirSync(dir)
  .filter((f) => f.endsWith('.sql'))
  .sort()

function apply(db: DatabaseSync, file: string) {
  for (const stmt of readFileSync(new URL(file, dir), 'utf8').split('--> statement-breakpoint')) {
    if (stmt.trim()) db.exec(stmt)
  }
}

const columns = (db: DatabaseSync, table: string) =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name)

describe('migration 0011_invoice_confirm', () => {
  it('moves every verify_url into confirm without touching rows that reference invoices', () => {
    const db = new DatabaseSync(':memory:')
    db.exec('PRAGMA foreign_keys = ON')
    const target = migrations.indexOf('0011_invoice_confirm.sql')
    expect(target).toBeGreaterThan(0)
    for (const f of migrations.slice(0, target)) apply(db, f)

    db.exec(`
      INSERT INTO creators (id) VALUES ('c1');
      INSERT INTO projects (id, creator_id, slug, title) VALUES ('p1', 'c1', 'well', 'Well');
      INSERT INTO invoices (id, project_id, amount_msat, bolt11, payment_hash, verify_url, status, expires_at) VALUES
        ('i1', 'p1', 1000, 'lnbc1', 'h1', 'https://wallet.example/v/1', 'pending', 1),
        ('i2', 'p1', 2000, 'lnbc2', 'h2', 'https://wallet.example/v/2?a=1&b="x"', 'paid', 1),
        ('i3', 'p1', 3000, 'lnbc3', 'h3', 'https://other.example/v/3', 'expired', 1);
      INSERT INTO sprinkles (id, amount_msat, project_count, per_project_msat, bolt11, payment_hash, expires_at)
        VALUES ('s1', 2000, 1, 2000, 'lnbcs', 'hs', 1);
      INSERT INTO sprinkle_payouts (id, sprinkle_id, project_id, invoice_id, amount_msat, status)
        VALUES ('sp1', 's1', 'p1', 'i2', 2000, 'paying');
    `)

    apply(db, migrations[target]!)

    expect(columns(db, 'invoices')).not.toContain('verify_url')
    const rows = db.prepare('SELECT id, confirm, status FROM invoices ORDER BY id').all() as { id: string; confirm: string; status: string }[]
    expect(rows.map((r) => ({ id: r.id, status: r.status, confirm: JSON.parse(r.confirm) }))).toEqual([
      { id: 'i1', status: 'pending', confirm: { method: 'lud21', verifyUrl: 'https://wallet.example/v/1' } },
      { id: 'i2', status: 'paid', confirm: { method: 'lud21', verifyUrl: 'https://wallet.example/v/2?a=1&b="x"' } },
      { id: 'i3', status: 'expired', confirm: { method: 'lud21', verifyUrl: 'https://other.example/v/3' } },
    ])
    expect(db.prepare('SELECT invoice_id FROM sprinkle_payouts').get()).toEqual({ invoice_id: 'i2' })
  })
})

describe('ProjectRoom pending table', () => {
  const exec = (db: DatabaseSync) => (query: string) => {
    const rows = db.prepare(query).all()
    return { toArray: () => rows }
  }

  it('converts an object created before Confirm, keeping its in-flight rows', () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`
      CREATE TABLE pending (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, verify_url TEXT NOT NULL, payment_hash TEXT NOT NULL,
        amount_msat INTEGER NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        next_check_at INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX pending_next ON pending(next_check_at);
      INSERT INTO pending VALUES ('i1', 'p1', 'https://wallet.example/v/1', 'h1', 1000, 1, 2, 3, 2);
    `)

    migratePending(exec(db))
    migratePending(exec(db))

    expect(columns(db, 'pending')).not.toContain('verify_url')
    const row = db.prepare('SELECT * FROM pending').get() as Record<string, unknown>
    expect({ ...row, confirm: JSON.parse(row.confirm as string) }).toEqual({
      id: 'i1',
      project_id: 'p1',
      confirm: { method: 'lud21', verifyUrl: 'https://wallet.example/v/1' },
      payment_hash: 'h1',
      amount_msat: 1000,
      created_at: 1,
      expires_at: 2,
      next_check_at: 3,
      failures: 2,
      bolt11: '',
    })
  })

  it('adds bolt11 to an object created with confirm but before zap invoices', () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`
      CREATE TABLE pending (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, confirm TEXT NOT NULL, payment_hash TEXT NOT NULL,
        amount_msat INTEGER NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        next_check_at INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO pending VALUES ('i1', 'p1', '{"method":"lud21","verifyUrl":"https://wallet.example/v/1"}', 'h1', 1000, 1, 2, 3, 0);
    `)
    migratePending(exec(db))
    migratePending(exec(db))
    expect(db.prepare('SELECT id, confirm, bolt11 FROM pending').get()).toEqual({
      id: 'i1',
      confirm: '{"method":"lud21","verifyUrl":"https://wallet.example/v/1"}',
      bolt11: '',
    })
  })

  it('creates the table fresh with confirm and bolt11', () => {
    const db = new DatabaseSync(':memory:')
    migratePending(exec(db))
    migratePending(exec(db))
    expect(columns(db, 'pending')).toEqual([
      'id', 'project_id', 'confirm', 'payment_hash', 'amount_msat', 'created_at', 'expires_at', 'next_check_at', 'failures', 'bolt11',
    ])
  })
})
