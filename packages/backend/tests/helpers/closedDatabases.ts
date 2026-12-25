// Which SQLite files were let go while something ran. A handle that stays open does not show on POSIX; on Windows it keeps
// the file, and the folder it lies in, from being removed.
import { Database } from 'bun:sqlite'
import { spyOn } from 'bun:test'

/** The files whose handles `run` closed, in that order. */
export async function databasesClosedBy(run: () => Promise<unknown>): Promise<string[]> {
  const closed: string[] = []
  const close = Database.prototype.close
  const closing = spyOn(Database.prototype, 'close').mockImplementation(function (
    this: Database,
    ...args: Parameters<Database['close']>
  ) {
    closed.push(this.filename)
    close.apply(this, args)
  })
  try {
    await run()
  } finally {
    closing.mockRestore()
  }
  return closed
}
