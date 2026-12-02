/**
 * Creates the pending table, and upgrades older ones in place, since objects in production hold
 * in-flight rows: a bare verify_url becomes a Confirm, and bolt11 (which zap receipts are matched
 * by) is added empty for rows that predate it.
 */
export function migratePending(exec: (query: string) => { toArray(): unknown[] }): void {
  exec(`
    CREATE TABLE IF NOT EXISTS pending (
      id            TEXT PRIMARY KEY,
      project_id    TEXT NOT NULL,
      confirm       TEXT NOT NULL,
      payment_hash  TEXT NOT NULL,
      amount_msat   INTEGER NOT NULL,
      created_at    INTEGER NOT NULL,
      expires_at    INTEGER NOT NULL,
      next_check_at INTEGER NOT NULL,
      failures      INTEGER NOT NULL DEFAULT 0,
      bolt11        TEXT NOT NULL DEFAULT ''
    )`)
  exec('CREATE INDEX IF NOT EXISTS pending_next ON pending(next_check_at)')
  const columns = new Set((exec('PRAGMA table_info(pending)').toArray() as { name: string }[]).map((c) => c.name))
  if (columns.has('verify_url')) {
    exec('ALTER TABLE pending ADD COLUMN confirm TEXT')
    exec(`UPDATE pending SET confirm = json_object('method', 'lud21', 'verifyUrl', verify_url)`)
    exec('ALTER TABLE pending DROP COLUMN verify_url')
  }
  if (!columns.has('bolt11')) exec(`ALTER TABLE pending ADD COLUMN bolt11 TEXT NOT NULL DEFAULT ''`)
}
