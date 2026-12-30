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
 * (`startAgent`, `acquireSessionData`, `initializeAgent` in
 * `@deepseek-ai/dsh-agent-loop`): create, open or take over the Session's
 * data, which holds the write ownership, construct the Session from it and
 * store what storage has not received, enter and announce the Session, give
 * back an interrupted claim, run setup and its commit, enter and announce the
 * Agent, roll back on failure, and tear down in order. Opening the data for a
 * resume closes a turn a crash left open.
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
  AgentStartRequest,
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
  log(message: string): void
}

interface NativeInitialization {
  readonly session: Session
  /** The data `session` was constructed from; the initialization closes it on rollback and at teardown. */
  readonly data: SessionData
  readonly harness: HarnessId
  /** The events the Session starts with: an inherited or imported log, or the stored log plus its closers. */
  readonly history: readonly SessionEvent[]
  readonly agentOptions: AgentOptions
  readonly source: SessionStartSource
  readonly setup?: AgentSetup | undefined
  readonly signal?: AbortSignal | undefined
}

/** The caller's Error as it is, or an Error with its cancellation reason as the cause. */
function creationAborted(id: SessionId, reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(`agent "${id}" creation aborted`, { cause: reason })
}

/** Await `operation`, or throw as soon as `signal` aborts. */
async function raceAbort<T>(operation: PromiseLike<T> | T, signal: AbortSignal, id: SessionId): Promise<T> {
  if (signal.aborted) throw creationAborted(id, signal.reason)
  let onAbort!: () => void
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(creationAborted(id, signal.reason))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([Promise.resolve(operation), aborted])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** The preset a stored session runs: its header's, or the last switch before its first turn. */
async function storedPreset(handle: SessionHandle, signal: AbortSignal): Promise<string | undefined> {
  let preset = handle.header.agentPreset
  // Presets switch only while a session is blank, so the scan stops at the first turn.
  for (let offset = 0; ; offset += 64) {
    const { events } = await handle.read(offset, 64, { signal })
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

/** What is wrong with the value in the loop's `factory` field; undefined when it is an `AgentFactory`. */
function factoryProblem(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return `is ${value === null ? 'null' : typeof value}`
  return typeof (value as Partial<AgentFactory>).start === 'function' ? undefined : 'lacks start'
}

export default class NativeAwareLoop extends AgentLoop {
  private driver?: NativeDriver
  private readonly host: Context
  /** Every live handle this factory made, of either kind; a preset switch may replace one. */
  private readonly handles = new Map<SessionId, AgentHandle>()
  private readonly swapping = new Map<SessionId, Promise<void>>()
  private readonly native = new Set<() => Promise<void>>()
  /** Native starts and preset lookups in flight; the teardown waits for them to settle. */
  private readonly starting = new Set<Promise<void>>()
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
      const results = await Promise.allSettled([...[...this.native].map((dispose) => dispose()), ...this.starting])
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
   * Put a routing factory in place of the loop's. dsh-agent-loop (0.4.0 on) keeps
   * its creation path private and registers it on `ctx.agents` through its private
   * `factory` field, a plain object with `start`; there is no public way to register
   * another factory in its place, so this is the one place the plugin reaches into
   * the loop's internals. When the field no longer holds such an object, the loop's
   * startup fails here rather than run every session on dsh's loop without saying so.
   */
  private routeFactory(): void {
    const slot = this as unknown as { factory: unknown }
    const problem = factoryProblem(slot.factory)
    if (problem) {
      throw new Error(
        'dsh-native-harness/loop routes native presets by replacing the private `factory` field of @deepseek-ai/dsh-agent-loop, ' +
          `which it expects to be an object with start; in this dsh the field ${problem}. ` +
          'The loop changed its internals: update dsh-native-harness, or enable the `agent-loop` row again in place of `native-agent-loop`.',
      )
    }
    const loop = slot.factory as AgentFactory
    // A plain object, like the loop's: ctx.agents calls it as-is with the caller as `ownerCtx`.
    const factory: AgentFactory = { start: (ownerCtx, request) => this.routeStart(loop, ownerCtx, request) }
    slot.factory = factory
  }

  private async routeStart(loop: AgentFactory, ownerCtx: Context, request: AgentStartRequest): Promise<AgentHandle> {
    const harness = await this.settling(this.requestedHarness(ownerCtx, request))
    const handle = harness ? await this.settling(this.startNative(ownerCtx, request, harness)) : await loop.start(ownerCtx, request)
    return this.published(handle)
  }

  /** Have the factory's teardown wait until `job` settles. */
  private settling<T>(job: Promise<T>): Promise<T> {
    // Failures belong to the caller; the teardown only waits.
    const settled = job.then(
      () => {},
      () => {},
    )
    this.starting.add(settled)
    void settled.then(() => this.starting.delete(settled))
    return job
  }

  /**
   * The harness that runs the requested session; undefined leaves it to dsh's loop.
   *
   * dsh forks a session by handing over the child's data, which does not have to name
   * the parent; the first open finds the native conversation to fork by the assistant
   * message the child inherited (`SessionRuntime`).
   */
  private async requestedHarness(ownerCtx: Context, request: AgentStartRequest): Promise<HarnessId | undefined> {
    const driver = this.driver
    switch (request.kind) {
      case 'create':
        return driver?.harnessOf(request.meta?.agentPreset)
      case 'data':
        // The data is the factory's from here on, so a failed read closes it.
        try {
          return driver?.harnessOf(dataPreset(request.data, await request.data.readEvents()))
        } catch (error) {
          await this.closeWriter(request.data)
          throw error
        }
      case 'resume': {
        const persistence = this.host.get('sessionPersistence')
        // Without a backend nothing can resume; dsh's loop reports it.
        if (!driver || !persistence) return undefined
        return this.acquire(ownerCtx, request, async (signal) => {
          const handle = await persistence.open(request.sessionId, 'read', { signal })
          try {
            return driver.harnessOf(await storedPreset(handle, signal))
          } finally {
            await handle.close()
          }
        })
      }
    }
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
    // Queued before the loop began to unload: its teardown disposes the Agent, and a swap could not listen any more.
    if (!this.host.fiber.isLive) return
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

  /** Run `operation` with a signal that the caller, the owner's disposal and the factory's teardown each abort. */
  private async acquire<T>(
    ownerCtx: Context,
    { sessionId, signal }: Exclude<AgentStartRequest, { kind: 'data' }>,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const ownerAbort = new AbortController()
    const fused = AbortSignal.any([...(signal ? [signal] : []), ownerAbort.signal, this.teardown.signal])
    let acquiring = true
    const unfollowOwner = ownerCtx.effect(
      () => () => {
        if (acquiring) ownerAbort.abort(new Error(`agent "${sessionId}" setup aborted: owner disposed during setup`))
      },
      `nativeAwareLoop.acquire(${sessionId})`,
    )
    try {
      fused.throwIfAborted()
      return await operation(fused)
    } catch (error) {
      if (fused.aborted && error === fused.reason) throw creationAborted(sessionId, error)
      throw error
    } finally {
      acquiring = false
      await unfollowOwner()
    }
  }

  /** Close data whose Agent did not start; the startup error stays the one reported. */
  private async closeWriter(data: SessionData): Promise<void> {
    try {
      await data.close()
    } catch (error) {
      this.host.logger.warn(`native-harness: closing session ${data.header.id} after its agent failed to start: ${errorChain(error)}`)
    }
  }

  /** A NativeAgent on new, handed-over or stored data; the data is closed on failure and at teardown. */
  private async startNative(ownerCtx: Context, request: AgentStartRequest, harness: HarnessId): Promise<AgentHandle> {
    const { signal, setup, agentOptions = {} } = request
    const resume = request.kind === 'resume'
    // Creating or opening takes the write ownership, which excludes a concurrent start of the same session. The
    // data service stops waiting on cancellation and closes a writer that arrives late.
    let data: SessionData | undefined =
      request.kind === 'data'
        ? request.data
        : await this.acquire(ownerCtx, request, (fused) =>
            request.kind === 'resume'
              ? this.host.sessionData.open(request.sessionId, { mode: 'write', signal: fused })
              : this.host.sessionData.create(request.sessionId, { ...request.meta }, { signal: fused }),
          )
    let preparation: SessionPreparation | undefined
    try {
      if (signal?.aborted) throw creationAborted(data.header.id, signal.reason)
      const history = await data.readEvents()
      preparation = SessionPreparation.create(this.host.sessions.prepare(data, { mode: resume ? 'restore' : 'create' }))
      if (resume) await data.flush()
      const owned = data
      data = undefined // the initialization owns the data from here on
      return await this.initializeNative(ownerCtx, {
        session: preparation.session,
        data: owned,
        harness,
        history,
        agentOptions,
        setup,
        signal,
        source: resume ? 'resume' : 'startup',
      })
    } finally {
      preparation?.[Symbol.dispose]()
      if (data) await this.closeWriter(data)
    }
  }

  /** From an acquired Session to a published NativeAgent, with rollback and ordered teardown. */
  private async initializeNative(ownerCtx: Context, init: NativeInitialization): Promise<AgentHandle> {
    const { session, data, harness, setup, signal: callerSignal } = init
    const id = session.id
    const driver = this.driver
    const loopCtx = this.host
    if (!driver) {
      await this.closeWriter(data)
      throw new Error('the native driver went away')
    }
    const abort = new AbortController()
    const onCallerAbort = () => abort.abort(creationAborted(id, callerSignal?.reason))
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
      ownerCtx.fiber.assertLive()
      if (this.teardown.signal.aborted) throw new Error('agent loop is not active')
      if (callerSignal?.aborted) throw creationAborted(id, callerSignal.reason)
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
      // The startup error stays the one reported.
      await dispose().catch((failure: unknown) => loopCtx.logger.warn(`native-harness: rolling back agent ${id}: ${errorChain(failure)}`))
      throw error
    }
  }
}
