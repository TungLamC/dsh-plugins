/**
 * NativeAwareLoop: dsh's agent loop, plus a second kind of Agent. The profile
 * patch mounts it in place of the `agent-loop` row; it still serves as
 * `agentLoop`, still holds the factory slot and registers the loop's
 * projections, so other plugins see no difference.
 *
 * With a driver attached (dsh-native-harness with `agentLayer` on), sessions
 * of a native preset get a NativeAgent; everything else goes to dsh's loop.
 * Without one it is dsh's loop.
 *
 * dsh's loop keeps its creation paths private and registers them on
 * `ctx.agents` through a private plain object, `factory`. Before the loop
 * registers it, this class puts a factory of its own in that field, which
 * routes each call by preset and hands the rest to the loop's (`routeFactory`).
 *
 * The native branch repeats the factory lifecycle of dsh's loop
 * (`createAgent`, `createFromData`, `resumeWith`, `initializeAgent` in
 * `@deepseek-ai/dsh-agent-loop`): create or open the Session's data, which
 * takes the write ownership, construct the Session from it and store what
 * storage has not received, enter and announce the Session, give back an
 * interrupted claim, run setup and its commit, enter and announce the Agent,
 * roll back on failure, and tear down in order. Opening the data for a resume
 * closes a turn a crash left open.
 *
 * A blank session changes presets without a new Agent (dsh's Web reuses
 * blank sessions). When the preset now wants the other kind of Agent, the
 * factory disposes the one it made and has the session controller resume the
 * session, which comes back on the right kind; pending input moves along.
 */
import { Service, type Context } from '@deepseek-ai/cordis'
import type {
  Agent,
  AgentFactory,
  AgentHandle,
  AgentOptions,
  AgentSetup,
  CreateAgentFromDataOptions,
  CreateAgentOptions,
  ResumeAgentOptions,
  SessionStartSource,
} from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { errorChain } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId, UserMessage } from '@deepseek-ai/dsh-session'
import type { SessionData } from '@deepseek-ai/dsh-session-data'
import type { SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import { SessionPreparation } from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { PROVIDERS, type HarnessId } from '../shared/types.ts'
import { NativeAgent, type NativeAgentDeps } from './agent/index.ts'
import { pendingInbox } from './agent/inbox.ts'

/** What dsh-native-harness lends the factory for sessions it runs. */
export interface NativeDriver {
  /** The harness that runs sessions of this preset on the Agent layer; undefined leaves them to dsh's loop. */
  harnessOf(preset: string | undefined): HarnessId | undefined
  deps(harness: HarnessId): NativeAgentDeps
  /** The native model a session runs, from its stored picks and the configured defaults. */
  model(session: Session, harness: HarnessId): Promise<string | undefined>
  /** A new session forks this parent; its first open forks the parent's native conversation. */
  forked(sessionId: string, harness: HarnessId, parentId: string): Promise<void>
  log(message: string): void
}

interface NativeInitialization {
  readonly session: Session
  /** The data `session` was constructed from; the initialization closes it on rollback and at teardown. */
  readonly data: SessionData
  readonly harness: HarnessId
  /** The events the Session starts with: a fork seed, or the stored log plus its closers. */
  readonly history: readonly SessionEvent[]
  readonly agentOptions: AgentOptions
  readonly source: SessionStartSource
  readonly setup?: AgentSetup | undefined
  readonly signal?: AbortSignal | undefined
}

/** Await `operation`, or throw as soon as `signal` aborts. */
async function raceAbort<T>(operation: PromiseLike<T> | T, signal: AbortSignal, id: SessionId): Promise<T> {
  const reason = () => (signal.reason instanceof Error ? signal.reason : new Error(`agent "${id}" creation aborted`, { cause: signal.reason }))
  if (signal.aborted) throw reason()
  let onAbort!: () => void
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(reason())
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([Promise.resolve(operation), aborted])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** The preset a stored session runs: its header's, or the last switch before its first turn. */
async function storedPreset(handle: SessionHandle, signal: AbortSignal | undefined): Promise<string | undefined> {
  let preset = handle.header.agentPreset
  // Presets switch only while a session is blank, so the scan stops at the first turn.
  for (let offset = 0; ; offset += 64) {
    const { events } = await handle.read(offset, 64, signal ? { signal } : {})
    for (const event of events) {
      if (event.type === 'turn/start') return preset
      if (event.type === 'agent-preset/selected') preset = (event.data as { agentPreset: string }).agentPreset
    }
    if (events.length < 64) return preset
  }
}

/** The preset a session's data runs, read the way `storedPreset` reads a stored one. */
function dataPreset(data: SessionData, events: readonly SessionEvent[]): string | undefined {
  let preset = data.header.agentPreset
  for (const event of events) {
    if (event.type === 'turn/start') break
    if (event.type === 'agent-preset/selected') preset = (event.data as { agentPreset: string }).agentPreset
  }
  return preset
}

/** The last model this harness's provider recorded. */
function recordedModel(events: readonly SessionEvent[], provider: string): { model?: string; effort?: string } {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!
    if (event.type !== 'model/selection') continue
    const data = event.data as { provider: string; model: string; reasoningEffort?: string }
    if (data.provider !== provider) return {}
    return { model: data.model, ...(data.reasoningEffort ? { effort: data.reasoningEffort } : {}) }
  }
  return {}
}

const FACTORY_METHODS = ['createAgent', 'resume', 'createFromData'] as const satisfies readonly (keyof AgentFactory)[]

/** The members of an `AgentFactory` that `value` lacks; empty when it has all three. */
function missingFactoryMethods(value: unknown): string[] {
  if (typeof value !== 'object' || value === null) return [...FACTORY_METHODS]
  return FACTORY_METHODS.filter((name) => typeof (value as Record<string, unknown>)[name] !== 'function')
}

export default class NativeAwareLoop extends AgentLoop {
  private driver?: NativeDriver
  private readonly host: Context
  /** Every live handle this factory made, of either kind; a preset switch may replace one. */
  private readonly handles = new Map<SessionId, AgentHandle>()
  private readonly swapping = new Map<SessionId, Promise<void>>()
  private readonly native = new Set<() => Promise<void>>()
  private readonly teardown = new AbortController()

  constructor(ctx: Context, config: ConstructorParameters<typeof AgentLoop>[1]) {
    super(ctx, config)
    this.host = ctx
  }

  protected override async [Service.init](): Promise<void> {
    // The loop registers `this.factory` on `ctx.agents` in its own init, so the field is replaced first.
    this.routeFactory()
    await super[Service.init]()
    const ctx = this.host
    // Registered after the loop's own teardown, so it runs first: native agents go before the loop.
    ctx.effect(() => async () => {
      this.teardown.abort(new Error('agent loop is not active'))
      const results = await Promise.allSettled([...this.native].map((dispose) => dispose()))
      for (const result of results) if (result.status === 'rejected') ctx.logger.warn(`native agent disposal failed: ${errorChain(result.reason)}`)
    }, 'nativeAwareLoop.native()')
    ctx.on(
      'session/event',
      (session, event) => {
        if (event.type === 'agent-preset/selected') queueMicrotask(() => void this.reconcile(session.id))
      },
      { global: true },
    )
  }

  /** Lend the factory a driver for native presets; the returned function takes it back. */
  attach(driver: NativeDriver): () => void {
    if (this.driver) throw new Error('a native driver is already attached')
    this.driver = driver
    return () => {
      if (this.driver === driver) this.driver = undefined
    }
  }

  // ---- the factory ----

  /**
   * Put a routing factory in place of the loop's. dsh-agent-loop (0.3.0 on) keeps
   * `createAgent`, `resume` and `createFromData` private and registers them on
   * `ctx.agents` through its private `factory` field, a plain object; there is no
   * public way to register another factory in its place, so this is the one place
   * the plugin reaches into the loop's internals. When the field no longer holds
   * such an object, the loop's startup fails here rather than run every session on
   * dsh's loop without saying so.
   */
  private routeFactory(): void {
    const slot = this as unknown as { factory: unknown }
    const missing = missingFactoryMethods(slot.factory)
    if (missing.length) {
      const found = typeof slot.factory === 'object' && slot.factory !== null ? `lacks ${missing.join(', ')}` : `is ${slot.factory === null ? 'null' : typeof slot.factory}`
      throw new Error(
        'dsh-native-harness/loop routes native presets by replacing the private `factory` field of @deepseek-ai/dsh-agent-loop, ' +
          `which it expects to be an object with createAgent, resume and createFromData; in this dsh the field ${found}. ` +
          'The loop changed its internals: update dsh-native-harness, or enable the `agent-loop` row again in place of `native-agent-loop`.',
      )
    }
    const loop = slot.factory as AgentFactory
    // A plain object, like the loop's: ctx.agents calls it as-is with the caller as `ownerCtx`.
    const factory: AgentFactory = {
      createAgent: (ownerCtx, options) => this.routeCreate(loop, ownerCtx, options),
      resume: (ownerCtx, options) => this.routeResume(loop, ownerCtx, options),
      createFromData: (ownerCtx, data, options) => this.routeCreateFromData(loop, ownerCtx, data, options),
    }
    slot.factory = factory
  }

  private async routeCreate(loop: AgentFactory, ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> {
    const harness = this.driver?.harnessOf(options.meta?.agentPreset)
    const handle = harness ? await this.createNative(ownerCtx, options, harness) : await loop.createAgent(ownerCtx, options)
    return this.published(handle)
  }

  /**
   * dsh's session controller forks through here. The child's data arrives without
   * naming its parent; the first open finds the native conversation to fork by the
   * assistant message the child inherited (`SessionRuntime`).
   */
  private async routeCreateFromData(
    loop: AgentFactory,
    ownerCtx: Context,
    data: SessionData,
    options: CreateAgentFromDataOptions,
  ): Promise<AgentHandle> {
    let history: readonly SessionEvent[]
    try {
      history = await data.readEvents()
    } catch (error) {
      await data.close().catch(() => {})
      throw error
    }
    const harness = this.driver?.harnessOf(dataPreset(data, history))
    const handle = harness
      ? await this.nativeFromData(ownerCtx, data, history, options, harness)
      : await loop.createFromData(ownerCtx, data, options)
    return this.published(handle)
  }

  private async routeResume(loop: AgentFactory, ownerCtx: Context, options: ResumeAgentOptions): Promise<AgentHandle> {
    const persistence = this.host.get('sessionPersistence')
    const driver = this.driver
    let harness: HarnessId | undefined
    if (driver && persistence) {
      const handle = await persistence.open(options.resumeSessionId, 'read', options.signal ? { signal: options.signal } : {})
      try {
        harness = driver.harnessOf(await storedPreset(handle, options.signal))
      } finally {
        await handle.close()
      }
    }
    // A harness was found only through a mounted persistence backend, which the resume needs too.
    const handle = harness ? await this.resumeNative(ownerCtx, options, harness) : await loop.resume(ownerCtx, options)
    return this.published(handle)
  }

  // ---- preset switches ----

  /** Track a published handle, then check that its kind still fits the preset (setup may have switched it). */
  private published(handle: AgentHandle): AgentHandle {
    const id = handle.agent.id
    const tracked: AgentHandle = {
      agent: handle.agent,
      dispose: async () => {
        if (this.handles.get(id) === tracked) this.handles.delete(id)
        await handle.dispose()
      },
    }
    this.handles.set(id, tracked)
    queueMicrotask(() => void this.reconcile(id))
    return tracked
  }

  /** The Agent a blank session runs must be the kind its preset wants. */
  private async reconcile(id: SessionId): Promise<void> {
    await this.swapping.get(id)
    const handle = this.handles.get(id)
    if (!handle) return
    const { agent } = handle
    const presets = this.host.get('agentPresets')
    const want = this.driver?.harnessOf(presets?.presetForSession(agent.session) ?? agent.session.header.agentPreset)
    const have = agent instanceof NativeAgent ? agent.harness : undefined
    if (want === have) return
    const boundary = this.host.agents.turnBoundaryOf(agent.session)
    if (boundary.lastTurn !== 0 || boundary.openTurnStartSeq !== null) return
    const swap = this.swap(id, handle).finally(() => {
      if (this.swapping.get(id) === swap) this.swapping.delete(id)
    })
    this.swapping.set(id, swap)
    await swap
  }

  /** Replace a blank session's Agent with one of the kind its preset wants, carrying its pending input. */
  private async swap(id: SessionId, handle: AgentHandle): Promise<void> {
    const { agent } = handle
    const carried: UserMessage[] = []
    const take = () => {
      for (const message of [...agent.inbox.nextStep, ...agent.inbox.nextTurn]) {
        try {
          if (agent.inbox.remove(message.id)) carried.push(message)
        } catch (error) {
          this.host.logger.warn(`native-harness: carrying ${message.id} over a preset switch failed: ${errorChain(error)}`)
        }
      }
    }
    take()
    // Input sent while the old Agent is being torn down moves along too.
    const off = this.host.on('agent/inbox/inserted', ({ agent: target }) => {
      if (target === agent) queueMicrotask(take)
    }, { global: true })
    try {
      await handle.dispose()
    } finally {
      off()
    }
    const controller = this.host.get('sessionController')
    if (!controller) return
    const result = await controller.resolveAgent(id)
    if (!('agent' in result)) {
      this.host.logger.warn(`native-harness: session ${id} did not come back after a preset switch: ${errorChain(result.error)}`)
      return
    }
    for (const message of carried) result.agent.followup(message)
  }

  // ---- the native branch of the factory lifecycle ----

  private async createNative(ownerCtx: Context, options: CreateAgentOptions, harness: HarnessId): Promise<AgentHandle> {
    const id = options.sessionId
    // Before anything is stored: a stored fork without this record would open a blank native conversation.
    if (options.parentSource) await this.driver?.forked(id, harness, options.parentSource.sessionId)
    // Creating the data takes the write ownership and stores the seed; a fork stores its parent's prefix with it.
    const creating = this.host.sessionData.create(id, options.meta === undefined ? undefined : { ...options.meta }, options)
    const data = options.signal ? await this.owned(creating, options.signal, id) : await creating
    let preparation: SessionPreparation
    try {
      preparation = SessionPreparation.create(this.host.sessions.prepare(data, { mode: 'create' }))
    } catch (error) {
      await data.close().catch(() => {})
      throw error
    }
    try {
      return await this.initializeNative(ownerCtx, {
        session: preparation.session,
        data,
        harness,
        history: options.seed ?? [],
        agentOptions: options.agentOptions ?? {},
        setup: options.setup,
        signal: options.signal,
        source: 'startup',
      })
    } finally {
      preparation[Symbol.dispose]()
    }
  }

  /** A NativeAgent on data the caller hands over; the data is closed on failure and at teardown. */
  private async nativeFromData(
    ownerCtx: Context,
    data: SessionData,
    history: readonly SessionEvent[],
    options: CreateAgentFromDataOptions,
    harness: HarnessId,
  ): Promise<AgentHandle> {
    let preparation: SessionPreparation
    try {
      preparation = SessionPreparation.create(this.host.sessions.prepare(data, { mode: options.mode }))
      // A cancelled handover stores no resume marker; the initialization reports the cancellation.
      if (options.mode === 'restore' && options.signal?.aborted !== true) await data.flush()
    } catch (error) {
      await data.close().catch(() => {})
      throw error
    }
    try {
      return await this.initializeNative(ownerCtx, {
        session: preparation.session,
        data,
        harness,
        history,
        agentOptions: options.agentOptions ?? {},
        setup: options.setup,
        signal: options.signal,
        source: options.mode === 'create' ? 'startup' : 'resume',
      })
    } finally {
      preparation[Symbol.dispose]()
    }
  }

  /** Await data being created or opened, or throw as soon as `signal` aborts; data that arrives after that is closed. */
  private async owned(pending: Promise<SessionData>, signal: AbortSignal, id: SessionId): Promise<SessionData> {
    try {
      return await raceAbort(pending, signal, id)
    } catch (error) {
      void pending.then((late) => late.close(), () => {})
      throw error
    }
  }

  private async resumeNative(ownerCtx: Context, options: ResumeAgentOptions, harness: HarnessId): Promise<AgentHandle> {
    const id = options.resumeSessionId
    const ownerAbort = new AbortController()
    const unfollowOwner = ownerCtx.effect(
      () => () => ownerAbort.abort(new Error(`agent "${id}" setup aborted: owner disposed during setup`)),
      `nativeAwareLoop.resume-load(${id})`,
    )
    const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), ownerAbort.signal, this.teardown.signal])
    let data: SessionData | undefined
    let preparation: SessionPreparation | undefined
    let history: readonly SessionEvent[] = []
    try {
      try {
        // Write ownership first: it excludes a concurrent resume of the same session.
        // Opening reads the stored log and stores the closers of a turn a crash left open.
        data = await this.owned(this.host.sessionData.open(id, { mode: 'write', signal }), signal, id)
        history = await data.readEvents()
        preparation = SessionPreparation.create(this.host.sessions.prepare(data, { mode: 'restore' }))
        await data.flush()
      } finally {
        await unfollowOwner()
      }
      ownerCtx.fiber.assertActive()
      if (this.teardown.signal.aborted) throw new Error('agent loop is not active')
      const owned = data
      data = undefined // the initialization owns the data from here on
      return await this.initializeNative(ownerCtx, {
        session: preparation.session,
        data: owned,
        harness,
        history,
        agentOptions: options.agentOptions ?? {},
        setup: options.setup,
        signal: options.signal,
        source: 'resume',
      })
    } finally {
      preparation?.[Symbol.dispose]()
      await data?.close().catch(() => {})
    }
  }

  /** From an acquired Session to a published NativeAgent, with rollback and ordered teardown. */
  private async initializeNative(ownerCtx: Context, init: NativeInitialization): Promise<AgentHandle> {
    const { session, data, harness, setup, signal: callerSignal } = init
    const id = session.id
    const driver = this.driver
    const loopCtx = this.host
    if (!driver) {
      await data.close().catch(() => {})
      throw new Error('the native driver went away')
    }
    const abort = new AbortController()
    const onCallerAbort = () =>
      abort.abort(callerSignal?.reason instanceof Error ? callerSignal.reason : new Error(`agent "${id}" creation aborted`, { cause: callerSignal?.reason }))
    const onTeardown = () => abort.abort(this.teardown.signal.reason)
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
    this.teardown.signal.addEventListener('abort', onTeardown, { once: true })

    let agent: NativeAgent | undefined
    let detachSession: (() => void) | undefined
    let detachAgent: (() => void) | undefined
    let publication: PromiseWithResolvers<void> | undefined
    let disposing: Promise<void> | undefined
    let ready = false
    // Reverse order, once: stop the agent, unwind its scope, close the data and its write handle, leave the registries.
    const teardown = (): Promise<void> =>
      (disposing ??= (async () => {
        abort.abort(new Error(`agent "${id}" lifecycle disposed`))
        const failures: unknown[] = []
        callerSignal?.removeEventListener('abort', onCallerAbort)
        this.teardown.signal.removeEventListener('abort', onTeardown)
        try {
          if (publication) await publication.promise
          if (agent) {
            agent.cancel({ kind: 'disposed' }, { keepInbox: !ready })
            await agent.dispose()
          }
        } catch (error) {
          failures.push(error)
        }
        try {
          await agent?.scope.dispose()
        } catch (error) {
          failures.push(error)
        }
        try {
          await data.close()
        } catch (error) {
          failures.push(error)
        }
        try {
          detachAgent?.()
          detachSession?.()
        } finally {
          this.native.delete(dispose)
        }
        if (failures.length === 1) throw failures[0]
        if (failures.length > 1) throw new AggregateError(failures, `agent "${id}" disposal failed`)
      })())
    let unfollowScope: (() => Promise<void> | void) | undefined
    let unfollowOwner: (() => Promise<void> | void) | undefined
    const dispose = async (): Promise<void> => {
      try {
        await teardown()
      } finally {
        await Promise.all([unfollowOwner?.(), unfollowScope?.()])
      }
    }
    this.native.add(dispose)
    try {
      ownerCtx.fiber.assertActive()
      if (this.teardown.signal.aborted) throw new Error('agent loop is not active')
      if (callerSignal?.aborted) throw callerSignal.reason instanceof Error ? callerSignal.reason : new Error(`agent "${id}" creation aborted`)
      const deps = driver.deps(harness)
      const recorded = recordedModel(init.history, PROVIDERS[harness])
      const pending = pendingInbox(init.history)
      const lastTurn = loopCtx.agents.turnBoundaryOf(session).lastTurn
      unfollowOwner = ownerCtx.effect(function* () {
        const created = (agent = new NativeAgent(
          loopCtx,
          session,
          init.agentOptions,
          deps,
          {
            lastTurn,
            ...(recorded.model ? { model: recorded.model } : {}),
            ...(recorded.effort ? { effort: recorded.effort as never } : {}),
            inbox: { 'next-turn': pending['next-turn'], 'next-step': pending['next-step'] },
          },
          abort.signal,
        ))
        // The scope lives on the loop's fiber, so it cannot unload before the teardown.
        unfollowScope = loopCtx.effect(function* () {
          yield created.scope.rawDispose
          yield () => teardown()
        }, `nativeAwareLoop.scope(${id})`)
        yield async () => {
          abort.abort(new Error(`agent "${id}" setup aborted: owner disposed during setup`))
          try {
            await teardown()
          } finally {
            await unfollowScope?.()
          }
        }
      }, `nativeAwareLoop.lifecycle(${id})`)

      const live = agent!
      const assertLive = () => {
        if (abort.signal.aborted) throw abort.signal.reason instanceof Error ? abort.signal.reason : new Error(String(abort.signal.reason))
      }
      return await live.runMaintenance(async () => {
        publication = Promise.withResolvers<void>()
        try {
          assertLive()
          // Before the Session enters the store: from then on the backend stores live events itself.
          await data.flush()
          assertLive()
          detachSession = live.ctx.sessions.enter(session)
          live.ctx.sessions.announce(session)
          assertLive()
          // Writes are open after announce: give back what an interrupted turn claimed before its first step.
          live.inbox.restore(pending.interrupted)
          const model = await driver.model(session, harness).catch((error: unknown) => {
            driver.log(`model of ${id}: ${errorChain(error)}`)
            return undefined
          })
          if (model) live.modelChanged(model)
          assertLive()
          const commit = await raceAbort(setup?.(live.ctx, live), abort.signal, id)
          assertLive()
          commit?.commit()
          assertLive()
          detachAgent = loopCtx.agents.enter(live)
          await loopCtx.agents.announce(live, init.source, abort.signal)
          assertLive()
          ready = true
          callerSignal?.removeEventListener('abort', onCallerAbort)
          return { agent: live as Agent, dispose }
        } catch (error) {
          // A failed initialization must not release queued input into a turn.
          live.cancel({ kind: 'disposed' }, { keepInbox: true })
          throw error
        } finally {
          publication.resolve()
          publication = undefined
        }
      })
    } catch (error) {
      await dispose().catch(() => {})
      throw error
    }
  }
}
