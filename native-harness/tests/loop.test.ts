/**
 * The Agent-layer factory (`NativeAwareLoop`) on installed dsh packages and dsh's JSONL
 * persistence backend: sessions of a native preset are created, resumed and built from
 * handed-over data on a NativeAgent, and what they store reads back.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { Context, FiberError } from '@deepseek-ai/cordis'
import Agents, { type AgentHandle } from '@deepseek-ai/dsh-agent'
import Llm, { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionLogOffset, type SessionEvent } from '@deepseek-ai/dsh-session'
import SessionData from '@deepseek-ai/dsh-session-data-persisted'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Projection from '@deepseek-ai/dsh-session-projection'
import Sessions from '@deepseek-ai/dsh-session-store'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import * as TodoTool from '@deepseek-ai/dsh-tool-todo'
import Tools from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { NativeAgent } from '../src/host/agent/index.ts'
import { FakeHarness, type FakeScript } from '../src/host/harness/fake.ts'
import NativeAwareLoop, { type NativeDriver } from '../src/host/loop.ts'
import { memoryStore } from '../src/host/store.ts'
import { harnessOfPreset } from '../src/shared/types.ts'
import { settle, testDeps, testRuntime, texts } from './agent-support.ts'

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

/**
 * One native turn answering each input with plain text. With `cuts`, the turn ends on a
 * cut of the session's own native conversation, as a harness that can fork reports it.
 */
const reply =
  (cuts: boolean): FakeScript =>
  (session, input) =>
    session.emit(
      { type: 'turn-start', turn: input.id, origin: 'user', inputIds: [input.id] },
      { type: 'call-start', call: `c-${input.id}` },
      { type: 'delta', call: `c-${input.id}`, block: 'text', key: 'm', text: `re: ${input.text}` },
      { type: 'call-end', call: `c-${input.id}` },
      {
        type: 'turn-end',
        turn: input.id,
        outcome: 'completed',
        ...(cuts ? { cut: { ref: threadOf(session.request.dshSessionId), at: input.id } } : {}),
      },
    )

const threadOf = (sessionId: string) => ({ harness: 'codex' as const, id: `thread-of-${sessionId}` })
const NATIVE = { cwd: process.cwd(), agentPreset: 'codex-native' }
const newId = () => SessionId(`session-${randomUUID()}`)

/**
 * dsh's composition with the factory in place of its agent loop, a Fake harness as the
 * driver, and sessions stored on disk. The runtime reads a session's log from the live session.
 */
async function factory(options: { cuts: boolean } = { cuts: false }) {
  const root = await mkdtemp(join(tmpdir(), 'native-harness-loop-'))
  const ctx = new Context()
  await ctx.plugin(Llm)
  await ctx.plugin(Sessions)
  await ctx.plugin(Persistence, { root })
  // Session data comes before the projection registry, which injects it; the services after it inject the registry.
  await ctx.plugin(SessionData)
  for (const plugin of [Projection, SystemPrompt, Tools, Agents, TokenMeter]) await ctx.plugin(plugin)
  await ctx.plugin(NativeRegistry)
  const loop = ctx.plugin(NativeAwareLoop)
  await loop
  await ctx.plugin(TodoTool, { allowParallelInProgress: true })
  const harness = new FakeHarness('codex', { models: [], modes: [], commands: [] }, reply(options.cuts))
  const store = memoryStore()
  const runtime = testRuntime(harness, store, async (sessionId, from, to) => {
    const view = ctx.agents.get(SessionId(sessionId))!.session.readonlyView()
    return [...(await view.readEvents(SessionLogOffset(from), SessionLogOffset(to)))]
  })
  const driver: NativeDriver = {
    harnessOf: (preset) => harnessOfPreset(preset),
    deps: () => testDeps(harness, runtime, { committed: [], selected: [] }),
    model: async () => undefined,
    log: () => {},
  }
  const detach = (ctx.agentLoop as unknown as NativeAwareLoop).attach(driver)
  cleanup.push(async () => {
    await runtime.closeAll()
    detach()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  return {
    ctx,
    /** The factory's own fiber. */
    loop,
    store,
    /** What the native session of a dsh session was opened from. */
    originOf: (id: SessionId) => harness.sessions.find((session) => session.request.dshSessionId === id)?.request.origin,
    /** What storage holds of a session nobody has open for writing. */
    async stored(id: SessionId): Promise<readonly SessionEvent[]> {
      await ctx.sessionPersistence.flush()
      return (await ctx.sessionData.open(id, { mode: 'read' })).readEvents()
    },
  }
}

async function turn(handle: AgentHandle, text: string): Promise<void> {
  handle.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  await settle(20)
  await handle.agent.whenIdle()
}

test('a session of a native preset is created, stored and resumed on a NativeAgent', async () => {
  const w = await factory()
  const id = newId()
  const created = await w.ctx.agents.create({ sessionId: id, meta: NATIVE })
  assert.ok(created.agent instanceof NativeAgent)
  await turn(created, 'one')
  await created.dispose()
  assert.deepEqual(texts(await w.stored(id)), ['re: one'])

  const resumed = await w.ctx.agents.resume({ resumeSessionId: id })
  assert.ok(resumed.agent instanceof NativeAgent)
  assert.equal(w.ctx.agents.turnBoundaryOf(resumed.agent.session).lastTurn, 1)
  await turn(resumed, 'two')
  await resumed.dispose()
  // Reading validates the stored log, so an event stored twice would fail here.
  const stored = await w.stored(id)
  assert.deepEqual(texts(stored), ['re: one', 're: two'])
  assert.deepEqual(stored.map((event) => event.seq), stored.map((_, index) => index))
})

/** Fork a live session after its last completed turn the way dsh's session controller does: its data forks, the factory gets the child's data. */
async function fork(w: Awaited<ReturnType<typeof factory>>, parent: AgentHandle): Promise<AgentHandle> {
  await w.ctx.sessionPersistence.flush()
  const source = parent.agent.session.readonlyView()
  const at = (await source.readEvents()).findLast((event) => event.type === 'turn/end')!.seq
  const child = await source.fork(newId(), { at, meta: { agentPreset: 'codex-native' } })
  return w.ctx.agents.createFromData(child)
}

test('a fork handed over as data, the way dsh forks a session, continues the native conversation of the turn it inherited', async () => {
  const w = await factory({ cuts: true })
  const parent = await w.ctx.agents.create({ sessionId: newId(), meta: NATIVE })
  await turn(parent, 'one')
  const forked = await fork(w, parent)
  assert.ok(forked.agent instanceof NativeAgent)
  assert.equal(forked.agent.session.header.isSeeded, true)
  assert.equal(forked.agent.session.header.parentSession, undefined)
  assert.equal(w.ctx.agents.turnBoundaryOf(forked.agent.session).lastTurn, 1)
  await turn(forked, 'two')

  // Nothing names the parent: the answer the child inherited leads to its native conversation.
  const cut = w.store.records.get(parent.agent.id)!.checkpoints[0]!.cut
  assert.deepEqual(cut.ref, threadOf(parent.agent.id))
  assert.deepEqual(w.originOf(forked.agent.id), { kind: 'fork', cut })
  await forked.dispose()
  await parent.dispose()
  assert.deepEqual(texts(await w.stored(forked.agent.id)), ['re: one', 're: two'])
})

test('a fork of a fork continues from the session that ran the turn', async () => {
  const w = await factory({ cuts: true })
  const first = await w.ctx.agents.create({ sessionId: newId(), meta: NATIVE })
  await turn(first, 'one')
  // The middle session never runs a turn, so it has no native conversation and no checkpoint of its own.
  const middle = await fork(w, first)
  const last = await fork(w, middle)
  await turn(last, 'two')
  assert.equal(w.store.records.get(middle.agent.id), undefined)
  assert.deepEqual(w.originOf(last.agent.id), { kind: 'fork', cut: w.store.records.get(first.agent.id)!.checkpoints[0]!.cut })
  for (const handle of [last, middle, first]) await handle.dispose()
})

test('a fork whose inherited turn left no cut starts a new native context and says so', async () => {
  const w = await factory({ cuts: false })
  const parent = await w.ctx.agents.create({ sessionId: newId(), meta: NATIVE })
  await turn(parent, 'one')
  const forked = await fork(w, parent)
  assert.ok(forked.agent instanceof NativeAgent)
  await turn(forked, 'two')
  assert.deepEqual(w.originOf(forked.agent.id), { kind: 'new' })
  await forked.dispose()
  await parent.dispose()
  const answers = texts(await w.stored(forked.agent.id))
  assert.equal(answers[0], 're: one')
  assert.match(answers.slice(1).join('\n'), /parent context was not inherited/)
  assert.match(answers.at(-1)!, /re: two/)
})

/** NativeAwareLoop on a dsh whose agent loop holds `held` in the private `factory` field the plugin replaces. */
const reshaped = (held: unknown) =>
  class extends NativeAwareLoop {
    constructor(ctx: Context, config: ConstructorParameters<typeof NativeAwareLoop>[1]) {
      super(ctx, config)
      ;(this as unknown as { factory: unknown }).factory = held
    }
  }

test('a dsh whose agent loop has no factory field to replace fails the loop at startup instead of running every session on dsh\'s loop', async () => {
  const cases: [held: unknown, said: RegExp][] = [
    [undefined, /`factory` field of @deepseek-ai\/dsh-agent-loop.*the field is undefined/],
    // The shape before dsh 0.4.0.
    [{ createAgent: async () => {}, resume: async () => {}, createFromData: async () => {} }, /`factory` field of @deepseek-ai\/dsh-agent-loop.*the field lacks start/],
  ]
  for (const [held, said] of cases) {
    const ctx = new Context()
    cleanup.push(() => ctx.fiber.dispose())
    for (const plugin of [Llm, Sessions, SessionData, Projection, SystemPrompt, Tools, Agents]) await ctx.plugin(plugin)
    await assert.rejects(async () => {
      await ctx.plugin(reshaped(held))
    }, said)
    // No factory took the slot: creating an Agent fails rather than landing on dsh's loop.
    await assert.rejects(ctx.agents.create({ sessionId: newId(), meta: NATIVE }), /no agent factory registered/)
  }
})

test('data of another preset handed to the factory stays on dsh\'s loop', async () => {
  const w = await factory()
  const data = await w.ctx.sessionData.create(newId(), { cwd: process.cwd() })
  const handle = await w.ctx.agents.createFromData(data)
  assert.ok(!(handle.agent instanceof NativeAgent))
  await handle.dispose()
})

/** Hold back the writers `open` returns for write until `release`, as slow storage does; `closed` counts the ones closed again. */
function slowWriters(ctx: Context) {
  const gate = Promise.withResolvers<void>()
  const reached = Promise.withResolvers<void>()
  const seen = { closed: 0 }
  const persistence = ctx.sessionPersistence
  const open = persistence.open.bind(persistence)
  persistence.open = async (id, access, options) => {
    if (access !== 'write') return open(id, access, options)
    // Storage that does not watch the signal: the writer still arrives after a cancellation.
    const handle = await open(id, access)
    const close = handle.close.bind(handle)
    handle.close = async () => {
      seen.closed++
      await close()
    }
    reached.resolve()
    await gate.promise
    return handle
  }
  return { reached: reached.promise, seen, release: () => gate.resolve(), restore: () => void (persistence.open = open) }
}

test('a resume cancelled while it waits for the writer fails at once, and the late writer is closed', async () => {
  const w = await factory()
  const id = newId()
  const created = await w.ctx.agents.create({ sessionId: id, meta: NATIVE })
  await turn(created, 'one')
  await created.dispose()

  const slow = slowWriters(w.ctx)
  const cancel = new AbortController()
  const resuming = w.ctx.agents.resume({ resumeSessionId: id, signal: cancel.signal })
  const refused = assert.rejects(resuming, /changed my mind/)
  await slow.reached
  cancel.abort(new Error('changed my mind'))
  await refused
  assert.equal(slow.seen.closed, 0)
  slow.release()
  await settle(20)
  assert.equal(slow.seen.closed, 1)
  slow.restore()

  // The writer was given back, so the session opens again.
  const resumed = await w.ctx.agents.resume({ resumeSessionId: id })
  assert.ok(resumed.agent instanceof NativeAgent)
  await resumed.dispose()
})

test('unloading the loop cancels a native start that waits for its writer', async () => {
  const w = await factory()
  const id = newId()
  const created = await w.ctx.agents.create({ sessionId: id, meta: NATIVE })
  await turn(created, 'one')
  await created.dispose()
  const slow = slowWriters(w.ctx)
  const refused = assert.rejects(w.ctx.agents.resume({ resumeSessionId: id }), /agent loop is not active/)
  await slow.reached
  await w.loop.dispose()
  await refused
  slow.release()
  await settle(20)
  assert.equal(slow.seen.closed, 1)
})

test('an owner that unloads while its native agent starts gets no agent, and the data it handed over is closed', async () => {
  const w = await factory()
  const data = await w.ctx.sessionData.create(newId(), { cwd: process.cwd(), agentPreset: 'codex-native' })
  let closed = 0
  const close = data.close.bind(data)
  data.close = async () => {
    closed++
    await close()
  }
  let owned!: Context
  const owner = w.ctx.plugin({ inject: ['agents'], apply: (ctx: Context) => void (owned = ctx) })
  await owner
  const refused = assert.rejects(owned.agents.createFromData(data), (error) => FiberError.is(error) && error.code === 'NOT_LIVE')
  await owner.dispose()
  await refused
  assert.equal(closed, 1)
})

test('a preset switch that reaches the loop as it unloads is left to the teardown', async () => {
  const w = await factory()
  const created = await w.ctx.agents.create({ sessionId: newId(), meta: NATIVE })
  await settle()
  // The session now wants dsh's loop, so the factory would replace its agent.
  w.ctx.provide('agentPresets', { presetForSession: () => 'ptc' } as never)
  const failures: unknown[] = []
  const onFailure = (error: unknown) => failures.push(error)
  process.on('unhandledRejection', onFailure)
  try {
    created.agent.session.append('agent-preset/selected', { agentPreset: 'ptc' })
    await w.loop.dispose()
    await settle(20)
  } finally {
    process.off('unhandledRejection', onFailure)
  }
  assert.deepEqual(failures, [])
  assert.equal(w.ctx.agents.get(created.agent.id), undefined)
})
