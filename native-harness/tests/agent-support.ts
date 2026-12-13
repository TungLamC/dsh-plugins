/**
 * In-memory dsh composition (installed dsh packages) around a NativeAgent and a Fake harness.
 * dsh's agent loop is mounted for the `inbox` and `modelSelection` projections it registers,
 * as it is in a profile; the session itself is driven by the NativeAgent.
 */
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import Llm, { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { KNOWN_SESSION_EVENT_TYPES, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import SessionData from '@deepseek-ai/dsh-session-data-persisted'
import { assertReleasedV4Relationships } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import Projection from '@deepseek-ai/dsh-session-projection'
import Sessions from '@deepseek-ai/dsh-session-store'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import Agents, { type AssistantStreamFrame, type ModelSelection } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as TodoTool from '@deepseek-ai/dsh-tool-todo'
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { NativeAgent, type NativeAgentDeps } from '../src/host/agent/index.ts'
import { FakeHarness, type FakeScript } from '../src/host/harness/fake.ts'
import type { Harness } from '../src/host/harness/types.ts'
import { SessionRuntime } from '../src/host/runtime.ts'
import { memoryStore } from '../src/host/store.ts'

export interface AgentWorld {
  ctx: Context
  agent: NativeAgent
  fake: FakeHarness
  events: SessionEvent[]
  frames: AssistantStreamFrame[]
  statuses: string[]
  committed: { seq: number; at: string }[]
  selected: ModelSelection[]
  errors: unknown[]
  runtime: SessionRuntime
  store: ReturnType<typeof memoryStore>
  send(text: string): UserMessage
  steer(text: string): UserMessage
  idle(): Promise<void>
  close(): Promise<void>
}

export const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

/** A SessionRuntime over one harness whose interactions all say yes; it reads no session log unless `readEvents` does. */
export function testRuntime(
  harness: Harness,
  store: ReturnType<typeof memoryStore>,
  readEvents: ConstructorParameters<typeof SessionRuntime>[0]['readEvents'] = async () => [],
): SessionRuntime {
  return new SessionRuntime({
    harness: () => harness,
    store,
    settings: (_harness, _cwd, stored) => stored,
    ports: () => ({
      interactions: {
        approve: async () => ({ kind: 'allow' }),
        ask: async () => ({ answers: [] }),
        reviewPlan: async () => 'approve' as const,
      },
      signal: new AbortController().signal,
      log: () => {},
    }),
    readEvents,
    cwd: async (agent) => agent.session.header.cwd ?? process.cwd(),
  })
}

/** What a NativeAgent is given here: `runtime` over `harness`; commits and model picks are noted in `seen`. */
export function testDeps(
  harness: Harness,
  runtime: SessionRuntime,
  seen: { committed: AgentWorld['committed']; selected: ModelSelection[] },
): NativeAgentDeps {
  return {
    harness: harness.id,
    open: (agent, signal) => runtime.session(agent, harness.id, signal),
    close: (agent) => runtime.close(agent.id),
    prepare: async () => {},
    command: async () => undefined,
    control: async (_agent, argument) => ({ kind: 'success', text: `native: ${argument}` }),
    image: () => {
      throw new Error('no images in tests')
    },
    file: (block) => `[file ${block.attachment.name}]`,
    selectModel: (agent, selection) => {
      seen.selected.push(selection)
      void runtime.live(agent.id).then(async (native) => {
        await native?.apply({ model: selection.model })
        agent.modelChanged(selection.model, selection.reasoningEffort)
      })
    },
    contextWindow: () => {},
    saveRef: (agent, ref) => runtime.saveRef(agent.id, harness.id, ref),
    saveMode: (agent, mode) => runtime.saveMode(agent.id, harness.id, mode),
    saveEndpoint: (agent, endpoint) => runtime.saveEndpoint(agent.id, harness.id, endpoint),
    committed: async (agent, seq, cut, message) => {
      seen.committed.push({ seq, at: cut.at })
      await runtime.committed(agent.id, harness.id, seq, cut, message)
    },
    idleMs: 60_000,
    log: () => {},
  }
}

export async function agentWorld(
  script?: FakeScript,
  overrides: Partial<NativeAgentDeps> = {},
  options: { harness?: Harness; cwd?: string; model?: string } = {},
): Promise<AgentWorld> {
  const ctx = new Context()
  // No persistence backend is mounted, so the session data stays in memory.
  for (const plugin of [Llm, Sessions, SessionData, Projection, SystemPrompt, Tools, Agents, TokenMeter]) await ctx.plugin(plugin)
  await ctx.plugin(NativeRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TodoTool, { allowParallelInProgress: true })
  const fake = new FakeHarness('codex', { models: [], modes: [], commands: [] }, script)
  const harness = options.harness ?? fake
  const store = memoryStore()
  const committed: AgentWorld['committed'] = []
  const selected: ModelSelection[] = []
  const runtime = testRuntime(harness, store)
  const deps: NativeAgentDeps = { ...testDeps(harness, runtime, { committed, selected }), ...overrides }
  const events: SessionEvent[] = []
  const frames: AssistantStreamFrame[] = []
  const statuses: string[] = []
  const errors: unknown[] = []
  ctx.on('session/event', (_session, event) => void events.push(event))
  ctx.on('agent/assistant-stream', ({ frame }) => void frames.push(frame))
  ctx.on('agent/status', ({ status }) => void statuses.push(status))
  ctx.on('agent/error', ({ error }) => void errors.push(error))

  const data = await ctx.sessionData.create(SessionId(`session-${randomUUID()}`), {
    cwd: options.cwd ?? process.cwd(),
    agentPreset: 'codex-native',
  })
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  await data.flush()
  const leaveSessions = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  const lifetime = new AbortController()
  const agent = new NativeAgent(
    ctx,
    session,
    {},
    deps,
    { lastTurn: ctx.agents.turnBoundaryOf(session).lastTurn, ...(options.model ? { model: options.model } : {}) },
    lifetime.signal,
  )
  const leaveAgents = ctx.agents.enter(agent)
  await ctx.agents.announce(agent, 'startup')
  const message = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  return {
    ctx,
    agent,
    fake,
    events,
    frames,
    statuses,
    committed,
    selected,
    errors,
    runtime,
    store,
    send(text) {
      const sent = message(text)
      agent.followup(sent)
      return sent
    },
    steer(text) {
      const sent = message(text)
      agent.steer(sent)
      return sent
    },
    async idle() {
      await settle(20)
      await agent.whenIdle()
    },
    async close() {
      await agent.dispose()
      // What was written must read back cold: the persistence backend runs this check on every load.
      assertReleasedV4Relationships(
        { header: session.header as never, inheritedEventCount: session.inheritedEventCount, events: events as never },
        KNOWN_SESSION_EVENT_TYPES,
      )
      lifetime.abort()
      await agent.scope.dispose()
      leaveAgents()
      leaveSessions()
      await data.close()
      await runtime.closeAll()
    },
  }
}

/** Compact lines for asserting a session's event order. */
export function shape(events: readonly SessionEvent[]): string[] {
  return events.flatMap((event): string[] => {
    const data = event.data as Record<string, unknown>
    switch (event.type) {
      case 'turn/start':
        return [`turn/start ${data.turn}`]
      case 'turn/end': {
        const reason = data.reason as { kind: string; reason?: { kind: string }; error?: { message: string } }
        const detail = reason.reason ? ` ${reason.reason.kind}` : reason.error ? ` ${reason.error.message}` : ''
        return [`turn/end ${data.turn} ${reason.kind}${detail}`]
      }
      case 'step/start':
      case 'step/end':
        return [`${event.type} ${data.turn}.${data.step}`]
      case 'agent/inbox/spliced': {
        const removed = (data.removedCount as number | undefined) ?? 0
        const inserted = (data.inserted as unknown[]).length
        const change = [inserted ? `+${inserted}` : '', removed ? `-${removed}` : ''].filter(Boolean).join('')
        return [`inbox ${data.target} ${change}${data.outcome ? ` ${data.outcome}` : ''}`]
      }
      case 'user/message': {
        const message = event.data as unknown as UserMessage
        const text = message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
        return [`user ${message.source.kind} "${text}"`]
      }
      case 'assistant/message': {
        const blocks = (data.message as { content: { type: string; text?: string; name?: string }[] }).content
        const parts = blocks.map((block) => (block.type === 'text' ? `"${block.text}"` : block.type === 'tool-call' ? `call:${block.name}` : block.type))
        return [`assistant ${data.turn}.${data.step} [${parts.join(', ')}]${data.interrupted ? ' interrupted' : ''}`]
      }
      case 'assistant/attempt':
        return [`attempt ${data.turn}.${data.step}`]
      case 'tool/call':
        return [`tool/call ${data.turn}.${data.step} ${data.name}`]
      case 'tool/result': {
        const meta = data.meta as { status?: string } | undefined
        return [`tool/result ${data.turn}.${data.step}${meta?.status ? ` ${meta.status}` : ''}`]
      }
      case 'request/context':
        return [`request/context ${data.contextWindow ?? ''}`.trim()]
      case 'model/selection':
        return [`model/selection ${data.model}`]
      default:
        return [event.type]
    }
  })
}

export function texts(events: readonly SessionEvent[]): string[] {
  return events.flatMap((event) =>
    event.type === 'assistant/message'
      ? event.data.message.content.flatMap((block) => (block.type === 'text' ? [block.text] : []))
      : [],
  )
}
