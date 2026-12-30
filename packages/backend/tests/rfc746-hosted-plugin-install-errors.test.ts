// RFC-746 A — a hosted plugin installation runs inside the task image. When npm is missing there, the code of the
// ordinary installer has to come back: the page explains `npm-unavailable`, and anything else reaches whoever pressed the
// button as an internal error. A file of its own because it changes PATH, which no file of the shared test processes may.

import { expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeTaskImagePlugin } from '@/modules/resource-catalog/infrastructure/crewstation/taskImagePlugin'

test('without npm in the task image the installation says so', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rfc746-plugin-no-npm-')))
  const path = process.env.PATH
  try {
    process.env.PATH = root
    await expect(
      executeTaskImagePlugin(
        { method: 'install', pluginId: 'plugin', generationId: 'generation', spec: 'fixture@1' },
        undefined,
        root,
      ),
    ).rejects.toMatchObject({ code: 'npm-unavailable' })
  } finally {
    process.env.PATH = path
    rmSync(root, { recursive: true, force: true })
  }
})
