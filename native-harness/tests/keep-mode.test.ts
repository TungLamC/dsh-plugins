import assert from 'node:assert/strict'
import { test } from 'vitest'
import { keepBlankModes, type CreateOptions } from '../src/client/keep-mode.ts'

/** A Session service as the page has it: the Sessions it lists, and what its `create` was asked. */
function service(listed: Record<string, string | undefined>) {
  const asked: (CreateOptions | undefined)[] = []
  return {
    asked,
    list: {
      getSnapshot: () => ({
        byId: Object.fromEntries(Object.entries(listed).map(([id, agentPreset]) => [id, { projectionValues: { agentPreset } }])),
      }),
    },
    create(options?: CreateOptions): Promise<string> {
      // The service's own method: it reads the service it belongs to.
      this.asked.push(options)
      return Promise.resolve(options?.sessionId ?? 'session-new')
    },
  }
}

test('a blank reused with no mode named is asked for under the mode it has', async () => {
  const sessions = service({ 'session-a': 'claude-code-native' })
  keepBlankModes(sessions)
  const id = await sessions.create({ workspaceId: 'w', sessionId: 'session-a' })
  assert.equal(id, 'session-a')
  assert.deepEqual(sessions.asked, [{ workspaceId: 'w', sessionId: 'session-a', agentPreset: 'claude-code-native' }])
})

test('a mode the caller names stands, whatever the reused blank lists', async () => {
  const sessions = service({ 'session-a': 'claude-code-native' })
  keepBlankModes(sessions)
  await sessions.create({ workspaceId: 'w', sessionId: 'session-a', agentPreset: 'standard' })
  assert.deepEqual(sessions.asked, [{ workspaceId: 'w', sessionId: 'session-a', agentPreset: 'standard' }])
})

test('when the mode a blank lists is gone from the Host, the blank is reused with no mode named', async () => {
  const sessions = service({ 'session-a': 'removed-preset' })
  const create = sessions.create
  sessions.create = function (options) {
    // dsh's SessionCreateError carries the Host's failure as `rpcError`.
    if (options?.agentPreset === 'removed-preset') {
      this.asked.push(options)
      return Promise.reject(Object.assign(new Error('session create failed'), { rpcError: { code: 'agent-preset/not-found', message: 'Unknown agent preset: removed-preset' } }))
    }
    return create.call(this, options)
  }
  keepBlankModes(sessions)
  const id = await sessions.create({ workspaceId: 'w', sessionId: 'session-a' })
  assert.equal(id, 'session-a')
  assert.deepEqual(sessions.asked, [
    { workspaceId: 'w', sessionId: 'session-a', agentPreset: 'removed-preset' },
    { workspaceId: 'w', sessionId: 'session-a' },
  ])
})

test('any other failure of the create is the caller\'s, and nothing is asked twice', async () => {
  const sessions = service({ 'session-a': 'claude-code-native' })
  sessions.create = function (options) {
    this.asked.push(options)
    return Promise.reject(Object.assign(new Error('session create failed'), { rpcError: { code: 'session/conflict', message: 'another directory' } }))
  }
  keepBlankModes(sessions)
  await assert.rejects(sessions.create({ workspaceId: 'w', sessionId: 'session-a' }), /session create failed/)
  assert.equal(sessions.asked.length, 1)
})

test('undoing gives the service its own create back', async () => {
  const sessions = service({ 'session-a': 'claude-code-native' })
  const own = sessions.create
  const undo = keepBlankModes(sessions)
  undo()
  assert.equal(sessions.create, own)
  await sessions.create({ workspaceId: 'w', sessionId: 'session-a' })
  assert.deepEqual(sessions.asked, [{ workspaceId: 'w', sessionId: 'session-a' }])
})

test('a service whose create is its class\'s method is left with nothing of its own after undoing', async () => {
  // dsh's Session controller is a class instance: `create` is on its prototype.
  class Sessions {
    asked: (CreateOptions | undefined)[] = []
    list = { getSnapshot: () => ({ byId: { 'session-a': { projectionValues: { agentPreset: 'codex-native' } } } }) }
    create(options?: CreateOptions): Promise<string> {
      this.asked.push(options)
      return Promise.resolve('session-a')
    }
  }
  const sessions = new Sessions()
  const undo = keepBlankModes(sessions)
  await sessions.create({ workspaceId: 'w', sessionId: 'session-a' })
  assert.deepEqual(sessions.asked, [{ workspaceId: 'w', sessionId: 'session-a', agentPreset: 'codex-native' }])
  undo()
  assert.equal(Object.hasOwn(sessions, 'create'), false)
  assert.equal(sessions.create, Sessions.prototype.create)
})
