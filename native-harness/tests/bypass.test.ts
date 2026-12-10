import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { bypassRefused, ClaudeHarness } from '../src/host/harness/claude/index.ts'

test('Claude Code refuses bypass on offer only as root outside a sandbox', () => {
  assert.equal(bypassRefused({}, 1000), false)
  // No uid on Windows.
  assert.equal(bypassRefused({}, undefined), false)
  assert.equal(bypassRefused({}, 0), true)
  assert.equal(bypassRefused({ IS_SANDBOX: '0' }, 0), true)
  assert.equal(bypassRefused({ IS_SANDBOX: '1' }, 0), false)
  assert.equal(bypassRefused({ CLAUDE_CODE_BUBBLEWRAP: '1' }, 0), false)
})

/** A `claude` that records its arguments, then accepts every permission mode it is asked to set and records it; a leaked one exits by itself. */
async function stubClaude() {
  const dir = await mkdtemp(join(tmpdir(), 'nh-stub-claude-'))
  const command = join(dir, 'claude')
  await writeFile(
    command,
    `#!/usr/bin/env node
const fs = require('node:fs')
const record = (entry) => fs.appendFileSync(require('node:path').join(__dirname, 'log.jsonl'), JSON.stringify(entry) + '\\n')
record({ argv: process.argv.slice(2) })
let pending = ''
process.stdin.on('data', (chunk) => {
  const lines = (pending + chunk).split('\\n')
  pending = lines.pop()
  for (const line of lines.filter((line) => line.trim())) {
    const frame = JSON.parse(line)
    if (frame.type !== 'control_request' || frame.request.subtype !== 'set_permission_mode') continue
    record({ mode: frame.request.mode })
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id } }) + '\\n')
  }
})
setTimeout(() => process.exit(0), 10_000)
`,
  )
  await chmod(command, 0o755)
  const entries = async (): Promise<{ argv?: string[]; mode?: string }[]> =>
    (await readFile(join(dir, 'log.jsonl'), 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  /** Entries once `count` have shown up and stragglers had time to. */
  const settled = async (count: number) => {
    for (let i = 0; i < 150 && (await entries()).length < count; i++) await new Promise((resolve) => setTimeout(resolve, 20))
    await new Promise((resolve) => setTimeout(resolve, 300))
    return entries()
  }
  return { dir, command, settled, remove: () => rm(dir, { recursive: true, force: true }) }
}

const ports = {
  interactions: { approve: async () => ({ kind: 'allow' as const }), ask: async () => ({ answers: [] }), reviewPlan: async () => 'approve' as const },
  signal: new AbortController().signal,
  log: () => {},
}

// As root outside a sandbox the flag is left out, or no process would start.
test.skipIf(bypassRefused(process.env))('a Claude process starts with bypass on offer, so a running turn switches to it without a restart', async () => {
  const stub = await stubClaude()
  const harness = new ClaudeHarness({ command: stub.command, resolveVariable: async () => undefined })
  const session = await harness.open({ dshSessionId: 'session-stub', cwd: stub.dir, origin: { kind: 'new' }, settings: { mode: 'default' } }, ports)
  try {
    await session.send({ id: 'm1', text: 'hi', images: [] }, 'turn')
    const [start] = await stub.settled(1)
    // On offer, while the mode in effect is the session's own.
    assert.deepEqual(start?.argv?.filter((arg) => /^--(allow-dangerously-skip-permissions$|permission-mode=)/.test(arg)).sort(), [
      '--allow-dangerously-skip-permissions',
      '--permission-mode=default',
    ])
    // The turn is still open: a restart would have answered `next-turn` and waited for it.
    assert.deepEqual(await session.apply({ mode: 'bypassPermissions' }), { status: 'applied' })
    assert.deepEqual((await stub.settled(2)).slice(1), [{ mode: 'bypassPermissions' }])
  } finally {
    await session.close()
    await harness.close()
    await stub.remove()
  }
})
