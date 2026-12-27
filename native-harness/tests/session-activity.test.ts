import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { test } from 'vitest'
import { installTaskActivity } from '../src/host/session-activity.ts'

test('session activity follows native tasks across turns and preserves other providers', async () => {
  const ctx = new Context()
  const owner = SessionId('one')
  const tasks = [{ id: 'child', title: 'private task details' }]
  installTaskActivity(ctx, async id => id === owner ? tasks : [])
  const query = (sessionId: typeof owner) => ctx.waterfall(
    'workspace/session-activity', { sessionId }, async () => [{ kind: 'turn' as const }],
  )
  try {
    assert.deepEqual(await query(SessionId('two')), [{ kind: 'turn' }])
    assert.deepEqual(await query(owner), [{ kind: 'native-task', items: [{ id: 'child' }] }, { kind: 'turn' }])
    tasks.length = 0
    assert.deepEqual(await query(owner), [{ kind: 'turn' }])
  } finally {
    await ctx.fiber.dispose()
  }
})
