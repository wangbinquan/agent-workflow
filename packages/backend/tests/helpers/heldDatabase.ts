// Another process holds a whole SQLite file, as the last process to close one does for a moment while it writes the WAL back.
import { Database } from 'bun:sqlite'
import { writeFileSync } from 'node:fs'

export interface HeldDatabase {
  /** From now on the other process holds the file for a moment longer, then closes it and ends. */
  letGoSoon(): void
  readonly ended: Promise<number>
}

/** Takes the file whole: SQLite gives a connection in this mode the exclusive lock with its first read of a WAL database. */
export function takeWholeDatabase(path: string): Database {
  const database = new Database(path, { readwrite: true, create: false })
  database.exec('PRAGMA locking_mode = EXCLUSIVE')
  database.query('SELECT count(*) FROM sqlite_schema').get()
  return database
}

/** Resolves once another process holds the file. That process also ends by itself after half a minute. */
export async function holdDatabase(path: string, forMs = 300): Promise<HeldDatabase> {
  const go = `${path}.let-go`
  const child = Bun.spawn({
    cmd: [
      process.execPath,
      '-e',
      `const { takeWholeDatabase } = require(${JSON.stringify(import.meta.path)})
       const held = takeWholeDatabase(${JSON.stringify(path)})
       console.log('held')
       for (let waited = 0; waited < 30_000 && !require('node:fs').existsSync(${JSON.stringify(go)}); waited += 5) await Bun.sleep(5)
       await Bun.sleep(${forMs})
       held.close(true)`,
    ],
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'inherit',
  })
  const reader = child.stdout.getReader()
  const first = await reader.read()
  if (!new TextDecoder().decode(first.value).startsWith('held')) {
    child.kill()
    throw new Error('the other process did not get the database')
  }
  return { letGoSoon: () => writeFileSync(go, ''), ended: child.exited }
}
