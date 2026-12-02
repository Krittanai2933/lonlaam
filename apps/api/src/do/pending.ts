/**
 * Creates the pending table, and converts one created before Confirm existed in place:
 * objects in production hold in-flight rows with a bare verify_url.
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
      failures      INTEGER NOT NULL DEFAULT 0
    )`)
  exec('CREATE INDEX IF NOT EXISTS pending_next ON pending(next_check_at)')
  const columns = exec('PRAGMA table_info(pending)').toArray() as { name: string }[]
  if (!columns.some((c) => c.name === 'verify_url')) return
  exec('ALTER TABLE pending ADD COLUMN confirm TEXT')
  exec(`UPDATE pending SET confirm = json_object('method', 'lud21', 'verifyUrl', verify_url)`)
  exec('ALTER TABLE pending DROP COLUMN verify_url')
}
