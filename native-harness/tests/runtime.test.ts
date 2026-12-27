import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { FakeHarness, type FakeSession } from '../src/host/harness/fake.ts'
import { SessionRuntime, type RuntimeDeps } from '../src/host/runtime.ts'
import { emptyRecord, memoryStore } from '../src/host/store.ts'

function runtimeWith(overrides: Partial<RuntimeDeps>) {
  const store = memoryStore()
  const fake = new FakeHarness('codex', { models: [], modes: [], commands: [] })
  const runtime = new SessionRuntime({
    harness: () => fake,
    store,
    settings: (_harness, _cwd, stored) => stored,
    ports: () => ({
      interactions: { approve: async () => ({ kind: 'allow' }), ask: async () => ({ answers: [] }), reviewPlan: async () => 'approve' as const },
      signal: new AbortController().signal,
      log: () => {},
    }),
    readEvents: async () => [],
    cwd: async (agent) => agent.session.header.cwd ?? '/',
    ...overrides,
  })
  return { store, fake, runtime }
}

/** A log of 10 events outside the conversation, then `types` from seq 10 on; its assistant messages carry `message` as their dsh id. */
const inherited = (types: string[], message = 'message-1') =>
  [...Array.from({ length: 10 }, () => 'step/end'), ...types].map((type, seq) => ({
    seq,
    type,
    ...(type === 'assistant/message' ? { data: { message: { id: message } } } : {}),
  }))

const agentIn = (cwd: string) =>
  ({ id: 'session-x', session: { header: { cwd, isSeeded: false }, inheritedEventCount: 0 } }) as unknown as Agent

test('a native session opens in the directory dsh runs the session in, not the project it started from', async () => {
  const seen: string[] = []
  const { store, fake, runtime } = runtimeWith({
    cwd: async (agent) => {
      seen.push(agent.id)
      return '/project/.worktrees/feature'
    },
    settings: (_harness, cwd, stored) => ({ ...stored, mode: cwd }),
  })
  const opened = await runtime.session(agentIn('/project'), 'codex', new AbortController().signal)
  const request = (opened.native as FakeSession).request
  assert.deepEqual(seen, ['session-x'])
  assert.equal(request.cwd, '/project/.worktrees/feature')
  assert.equal(request.settings.mode, '/project/.worktrees/feature')
  assert.equal(fake.sessions.length, 1)
  assert.equal(store.records.get('session-x')?.cwd, '/project/.worktrees/feature')
})

test('the remembered directory follows the latest open', async () => {
  let directory = '/project/.worktrees/feature'
  const { store, runtime } = runtimeWith({ cwd: async () => directory })
  await runtime.session(agentIn('/project'), 'codex', new AbortController().signal)
  await runtime.close('session-x')
  directory = '/project'
  await runtime.session(agentIn('/project'), 'codex', new AbortController().signal)
  assert.equal(store.records.get('session-x')?.cwd, '/project')
})

test('a fork whose header names no parent forks from the parent an earlier version recorded', async () => {
  const { FakeHarness } = await import('../src/host/harness/fake.ts')
  const { memoryStore, emptyRecord } = await import('../src/host/store.ts')
  const store = memoryStore()
  const fake = new FakeHarness('codex', { models: [], modes: [], commands: [] })
  const ref = { harness: 'codex' as const, id: 'thread-parent' }
  await store.update('session-parent', () => ({ ...emptyRecord('codex'), checkpoints: [{ seq: 10, cut: { ref, at: 'turn-1' } }] }))
  const events = inherited(['assistant/message', 'step/end', 'turn/end'])
  const runtime = new SessionRuntime({
    harness: () => fake,
    store,
    settings: (_harness, _cwd, stored) => stored,
    ports: () => ({ interactions: { approve: async () => ({ kind: 'allow' }), ask: async () => ({ answers: [] }), reviewPlan: async () => 'approve' as const }, signal: new AbortController().signal, log: () => {} }),
    readEvents: async (_id, from, to) => events.filter((event) => event.seq >= from && event.seq < to) as never,
    cwd: async () => '/tmp',
  })
  const child = { id: 'session-child', session: { header: { isSeeded: true, cwd: '/tmp' }, inheritedEventCount: 13 } } as unknown as Agent
  await store.update('session-child', () => ({ ...emptyRecord('codex'), forkedFrom: 'session-parent' }))
  const opened = await runtime.session(child, 'codex', new AbortController().signal)
  assert.deepEqual((opened.native as unknown as { request: { origin: unknown } }).request.origin, { kind: 'fork', cut: { ref, at: 'turn-1' } })
})

/** A fork of 13 inherited events whose header names no parent, as dsh 0.2.3-alpha.4 forks a session. */
const fork = { id: 'session-fork', session: { header: { isSeeded: true, cwd: '/tmp' }, inheritedEventCount: 13 } } as unknown as Agent
const reading = (events: { seq: number }[]): Partial<RuntimeDeps> => ({
  readEvents: async (_id, from, to) => events.filter((event) => event.seq >= from && event.seq < to) as never,
})
const originOf = (opened: { native: unknown }) => (opened.native as FakeSession).request.origin

test('a fork continues the native conversation of the answer it inherited, whichever session ran the turn', async () => {
  const { store, runtime } = runtimeWith(reading(inherited(['assistant/message', 'step/end', 'turn/end'], 'message-a')))
  const ref = { harness: 'codex' as const, id: 'thread-that-ran-it' }
  // The record of a session the fork knows nothing of: not its parent by header, nor told to the factory.
  await store.update('session-elsewhere', () => ({
    ...emptyRecord('codex'),
    checkpoints: [
      { seq: 4, cut: { ref, at: 'turn-0' }, message: 'message-earlier' },
      { seq: 10, cut: { ref, at: 'turn-1' }, message: 'message-a' },
    ],
  }))
  const opened = await runtime.session(fork, 'codex', new AbortController().signal)
  assert.deepEqual(originOf(opened), { kind: 'fork', cut: { ref, at: 'turn-1' } })
  assert.equal(opened.notice, undefined)
})

test('a fork whose inherited answer no session checkpointed starts a new native context and says so', async () => {
  const { store, runtime } = runtimeWith(reading(inherited(['assistant/message', 'step/end', 'turn/end'], 'message-a')))
  await store.update('session-elsewhere', () => ({
    ...emptyRecord('codex'),
    checkpoints: [{ seq: 10, cut: { ref: { harness: 'codex', id: 'thread-other' }, at: 'turn-1' }, message: 'message-of-another-log' }],
  }))
  const opened = await runtime.session(fork, 'codex', new AbortController().signal)
  assert.deepEqual(originOf(opened), { kind: 'new' })
  assert.match(opened.notice ?? '', /parent context was not inherited/)
})

test('a fork cut after something the native side never saw does not continue from the earlier answer', async () => {
  const events = inherited(['assistant/message', 'step/end', 'turn/end', 'turn/start', 'user/message'], 'message-a')
  const { store, runtime } = runtimeWith(reading(events))
  await store.update('session-elsewhere', () => ({
    ...emptyRecord('codex'),
    checkpoints: [{ seq: 10, cut: { ref: { harness: 'codex', id: 'thread-that-ran-it' }, at: 'turn-1' }, message: 'message-a' }],
  }))
  const later = { id: 'session-fork', session: { header: { isSeeded: true, cwd: '/tmp' }, inheritedEventCount: 15 } } as unknown as Agent
  const opened = await runtime.session(later, 'codex', new AbortController().signal)
  assert.deepEqual(originOf(opened), { kind: 'new' })
  assert.ok(opened.notice)
})

test('a fork does not continue an answer another harness gave', async () => {
  const { store, runtime } = runtimeWith(reading(inherited(['assistant/message', 'step/end', 'turn/end'], 'message-a')))
  await store.update('session-elsewhere', () => ({
    ...emptyRecord('claude-code'),
    checkpoints: [{ seq: 10, cut: { ref: { harness: 'claude-code', id: 'conversation-1' }, at: 'm1' }, message: 'message-a' }],
  }))
  const opened = await runtime.session(fork, 'codex', new AbortController().signal)
  assert.deepEqual(originOf(opened), { kind: 'new' })
  assert.ok(opened.notice)
})

test('a committed turn keeps the id of its final answer with the checkpoint', async () => {
  const { store, runtime } = runtimeWith({})
  const cut = { ref: { harness: 'codex' as const, id: 'thread-1' }, at: 'turn-1' }
  await runtime.committed('session-x', 'codex', 10, cut, 'message-a')
  assert.deepEqual(store.records.get('session-x')?.checkpoints, [{ seq: 10, cut, message: 'message-a' }])
  assert.deepEqual(await store.checkpointOf('message-a'), { seq: 10, cut, message: 'message-a' })
  assert.equal(await store.checkpointOf('message-b'), undefined)
})
