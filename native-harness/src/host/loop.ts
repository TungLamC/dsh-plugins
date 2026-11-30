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
 * The native branch repeats the factory lifecycle of dsh's loop
 * (`initializeAgent`, `createStoredSession`, `appendUnstoredSuffix`,
 * `resumeWith` in `@deepseek-ai/dsh-agent-loop`): prepare the Session, take
 * the write handle and store the seed, enter and announce the Session, give
 * back an interrupted claim, run setup and its commit, enter and announce the
 * Agent, roll back on failure, and tear down in order. A resume closes a turn
 * a crash left open.
 *
 * A blank session changes presets without a new Agent (dsh's Web reuses
 * blank sessions). When the preset now wants the other kind of Agent, the
 * factory disposes the one it made and has the session controller resume the
 * session, which comes back on the right kind; pending input moves along.
 */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, AgentOptions, AgentSetup, CreateAgentOptions, ResumeAgentOptions, SessionStartSource } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { errorChain } from '@deepseek-ai/dsh-llm'
import {
  interruptedTurnClosers,
  SessionLogOffset,
  SessionPreparation,
  type Session,
  type SessionEvent,
  type SessionId,
  type UserMessage,
} from '@deepseek-ai/dsh-session'
import type { SessionHandle, SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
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

interface StoredSession {
  readonly handle: SessionHandle
  storedCount: number
}

interface NativeInitialization {
  readonly session: Session
  readonly harness: HarnessId
  /** The events the Session starts with: a fork seed, or the stored log plus its closers. */
  readonly history: readonly SessionEvent[]
  readonly agentOptions: AgentOptions
  readonly source: SessionStartSource
  readonly stored?: StoredSession | undefined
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

  override async createAgent(ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> {
    const harness = this.driver?.harnessOf(options.meta?.agentPreset)
    const handle = harness ? await this.createNative(ownerCtx, options, harness) : await super.createAgent(ownerCtx, options)
    return this.published(handle)
  }

  override async resume(ownerCtx: Context, options: ResumeAgentOptions): Promise<AgentHandle> {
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
    const handle = harness && persistence ? await this.resumeNative(ownerCtx, persistence, options, harness) : await super.resume(ownerCtx, options)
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
    const preparation = SessionPreparation.create(
      this.host.sessions.prepare(options.sessionId, {
        ...(options.seed === undefined ? {} : { seed: options.seed }),
        ...(options.meta === undefined ? {} : { meta: options.meta }),
        ...(options.inheritedEventCount === undefined ? {} : { inheritedEventCount: options.inheritedEventCount }),
      }),
    )
    try {
      if (options.parentSource) await this.driver?.forked(options.sessionId, harness, options.parentSource.sessionId)
      const stored = options.signal
        ? await raceAbort(this.storeNew(preparation.session, options.signal, options.parentSource), options.signal, options.sessionId)
        : await this.storeNew(preparation.session, undefined, options.parentSource)
      return await this.initializeNative(ownerCtx, {
        session: preparation.session,
        harness,
        history: options.seed ?? [],
        stored,
        agentOptions: options.agentOptions ?? {},
        setup: options.setup,
        signal: options.signal,
        source: 'startup',
      })
    } finally {
      preparation[Symbol.dispose]()
    }
  }

  /** Take a fresh session's write ownership; a fork stores its parent's prefix with it. */
  private async storeNew(
    session: Session,
    signal: AbortSignal | undefined,
    parentSource: CreateAgentOptions['parentSource'],
  ): Promise<StoredSession | undefined> {
    const persistence = this.host.get('sessionPersistence')
    if (!persistence) return undefined
    // dsh's loop stores the constructor log the same way; it is the one deprecated read this uses.
    // oxlint-disable-next-line typescript/no-deprecated
    const fork = parentSource === undefined ? undefined : { ...parentSource, events: session.snapshotEvents() }
    const handle = await persistence.create(session.header, {
      inheritedEventCount: session.inheritedEventCount,
      ...(fork ? { parentSource: fork } : {}),
      ...(signal ? { signal } : {}),
    })
    return { handle, storedCount: fork?.events.length ?? 0 }
  }

  /** Store the events appended since the stored cursor. */
  private async storeSuffix(stored: StoredSession | undefined, session: Session): Promise<void> {
    if (!stored) return
    // oxlint-disable-next-line typescript/no-deprecated
    const suffix = session.snapshotEvents(SessionLogOffset(stored.storedCount))
    if (suffix.length) await stored.handle.append(suffix)
    stored.storedCount += suffix.length
  }

  private async resumeNative(ownerCtx: Context, persistence: SessionPersistence, options: ResumeAgentOptions, harness: HarnessId): Promise<AgentHandle> {
    const id = options.resumeSessionId
    const ownerAbort = new AbortController()
    const unfollowOwner = ownerCtx.effect(
      () => () => ownerAbort.abort(new Error(`agent "${id}" setup aborted: owner disposed during setup`)),
      `nativeAwareLoop.resume-load(${id})`,
    )
    const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), ownerAbort.signal, this.teardown.signal])
    let handle: SessionHandle | undefined
    let preparation: SessionPreparation | undefined
    let stored: StoredSession | undefined
    let history: SessionEvent[] = []
    try {
      try {
        // Write ownership first: it excludes a concurrent resume of the same session.
        const opening = persistence.open(id, 'write', { signal })
        handle = await raceAbort(opening, signal, id).catch((error: unknown) => {
          void opening.then((late: SessionHandle) => late.close(), () => {})
          throw error
        })
        const read = await handle.read(0, undefined, { signal })
        signal.throwIfAborted()
        // A turn a crash left open gets its closers, appended like any batch.
        const closers = interruptedTurnClosers(read.events)
        if (closers.length) await handle.append(closers)
        history = [...read.events, ...closers]
        preparation = SessionPreparation.create(
          this.host.sessions.prepare(id, {
            seed: history,
            meta: structuredClone(handle.header),
            inheritedEventCount: handle.inheritedEventCount,
            eventState: read.eventState,
          }),
        )
        stored = { handle, storedCount: history.length }
        await this.storeSuffix(stored, preparation.session)
      } finally {
        await unfollowOwner()
      }
      ownerCtx.fiber.assertActive()
      if (this.teardown.signal.aborted) throw new Error('agent loop is not active')
      const owned = stored
      handle = undefined // the initialization owns the write handle from here on
      return await this.initializeNative(ownerCtx, {
        session: preparation.session,
        harness,
        history,
        stored: owned,
        agentOptions: options.agentOptions ?? {},
        setup: options.setup,
        signal: options.signal,
        source: 'resume',
      })
    } finally {
      preparation?.[Symbol.dispose]()
      await handle?.close().catch(() => {})
    }
  }

  /** From an acquired Session to a published NativeAgent, with rollback and ordered teardown. */
  private async initializeNative(ownerCtx: Context, init: NativeInitialization): Promise<AgentHandle> {
    const { session, harness, stored, setup, signal: callerSignal } = init
    const id = session.id
    const driver = this.driver
    const loopCtx = this.host
    if (!driver) {
      await stored?.handle.close().catch(() => {})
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
    // Reverse order, once: stop the agent, unwind its scope, close the write handle, leave the registries.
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
          await stored?.handle.close()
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
          await this.storeSuffix(stored, session)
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
