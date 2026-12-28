// Hold a real SQLite shared read transaction in a separate process.
// The parent waits for readyPath before attempting its operation, so lock overlap
// does not depend on scheduler timing. The transaction always has a bounded lifetime.
import { writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const [dbPath, readyPath, holdMsRaw] = process.argv.slice(2)
if (!dbPath || !readyPath || !holdMsRaw) throw new Error('usage: holder <db> <ready-file> <hold-ms>')
const holdMs = Number(holdMsRaw)
if (!Number.isFinite(holdMs) || holdMs < 0) throw new Error('hold-ms must be non-negative')

const db = new DatabaseSync(dbPath)
db.exec('PRAGMA busy_timeout = 0')
db.exec('BEGIN')
db.prepare('SELECT count(*) AS n FROM assertions').get()
writeFileSync(readyPath, 'read transaction open', 'utf8')
setTimeout(() => {
  try {
    db.exec('ROLLBACK')
  } finally {
    db.close()
  }
}, holdMs)
