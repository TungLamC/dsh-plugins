/**
 * The agent modes (dsh's agent presets) the new-session screen offers, and how
 * a pick reaches a session.
 *
 * A mode either runs on dsh's own loop or on a native harness, and a session's
 * Agent keeps the kind it was created with: switching a blank session between
 * kinds in place would make dsh rebuild it, and the page then treats that
 * session as removed. So a pick of the same kind switches the blank session in
 * place (`agentPresets.select`), while a pick of another kind opens a session
 * created with that mode (`uiWorkspace.startSession`, which reuses only a blank
 * that already runs the mode). Before any session exists the pick is staged and
 * applied when one becomes current, the way dsh's own chip does it.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { harnessOfPreset, type HarnessId } from '../shared/types.ts'
import type { Observed } from './ModelSeat.tsx'

export interface ModeOption {
  id: string
  name: string
  description?: string
  /** The native harness that runs it; absent for dsh's own loop. */
  harness?: HarnessId
}

export interface ModesState {
  options: readonly ModeOption[]
  /** The deployment default, for a screen with no session. */
  fallback: string
  /** A pick waiting for a session. */
  staged?: string
  error?: string
}

export interface Modes extends Observed<ModesState> {
  load(): void
  /** Pick a mode for the current blank session, or stage it when there is none. Resolves to a failure text. */
  choose(sessionId: string | undefined, id: string): Promise<string | undefined>
  /** Hand a staged pick to a blank session that became current. */
  settle(sessionId: string): void
}

/** The same kind runs on the same engine: dsh's loop, or one particular harness. */
export const sameKind = (a: string | undefined, b: string | undefined): boolean => harnessOfPreset(a) === harnessOfPreset(b)

/** Built-in presets publish no display copy; dsh's own locale names them (`presetDisplayText` in dsh-agent-preset-registry). */
const BUILT_IN: Readonly<Record<string, readonly [string, string]>> = {
  standard: ['presetStandardName', 'presetStandardDescription'],
  ptc: ['presetPtcName', 'presetPtcDescription'],
  minimal: ['presetMinimalName', 'presetMinimalDescription'],
  cordis: ['presetCordisName', 'presetCordisDescription'],
}
/** Shipped presets dsh shows only with the developer tools preference on. */
const DEVELOPER_ONLY = new Set(['ptc', 'minimal'])

interface RosterPreset {
  id: string
  name?: string
  description?: string
  isDefault?: boolean
  broken?: string
}
type RemoteResult<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string } }
interface PresetRemote {
  list(): Promise<RemoteResult<{ presets: RosterPreset[] }>>
  select(sessionId: string, id: string): Promise<RemoteResult<string>>
}
interface SessionList {
  getSnapshot(): { byId: Record<string, { blank?: boolean; projectionValues?: { agentPreset?: unknown } } | undefined> }
}

export function createModes(ctx: Context, startSession: (agentPreset: string) => void): Modes {
  const remote = (ctx.remote as unknown as { agentPresets: PresetRemote }).agentPresets
  const sessions = (ctx as unknown as { sessions: { list: SessionList } }).sessions.list
  const builtIn = (key: string) => (ctx.locale as unknown as { bind(ns: string): (key: string) => string }).bind('settings.agentPreset')(key)
  const developer = (ctx.get('configForms' as never) as { developerTools?: { enabled: Observed<boolean> } } | undefined)?.developerTools?.enabled
  let roster: RosterPreset[] = []
  let state: ModesState = { options: [], fallback: '' }
  let generation = 0
  const listeners = new Set<() => void>()
  const publish = (patch: Partial<ModesState>) => {
    state = { ...state, ...patch }
    for (const listener of listeners) listener()
  }
  const project = () => {
    const showAll = developer?.getSnapshot() ?? true
    const options = roster
      .filter((preset) => preset.broken === undefined)
      .filter((preset) => showAll || preset.name !== undefined || !DEVELOPER_ONLY.has(preset.id))
      .map((preset): ModeOption => {
        const keys = preset.name === undefined ? BUILT_IN[preset.id] : undefined
        const name = keys ? builtIn(keys[0]) : (preset.name ?? preset.id)
        const description = keys ? builtIn(keys[1]) : preset.description
        const harness = harnessOfPreset(preset.id)
        return { id: preset.id, name, ...(description ? { description } : {}), ...(harness ? { harness } : {}) }
      })
    const fallback = roster.find((preset) => preset.isDefault)?.id ?? roster[0]?.id ?? ''
    publish({ options, fallback })
  }
  const load = () => {
    const mine = ++generation
    void remote
      .list()
      .then((result) => {
        if (mine !== generation) return
        if (!result.ok) {
          // Without the preset service every session runs the host composition: nothing to pick.
          roster = []
          if (result.error.code !== 'gateway/invocation-unavailable') publish({ error: result.error.message })
        } else roster = result.value.presets
        project()
      })
      .catch((error: unknown) => {
        if (mine === generation) publish({ error: error instanceof Error ? error.message : String(error) })
      })
  }
  const presetOf = (sessionId: string) => {
    const value = sessions.getSnapshot().byId[sessionId as SessionId]?.projectionValues?.agentPreset
    return typeof value === 'string' ? value : undefined
  }
  const choose = async (sessionId: string | undefined, id: string): Promise<string | undefined> => {
    const summary = sessionId === undefined ? undefined : sessions.getSnapshot().byId[sessionId as SessionId]
    if (sessionId === undefined || summary === undefined || summary.blank !== true) {
      publish({ staged: id, error: undefined })
      return undefined
    }
    const current = presetOf(sessionId) ?? state.fallback
    publish({ staged: undefined, error: undefined })
    if (id === current) return undefined
    if (!sameKind(id, current)) {
      startSession(id)
      return undefined
    }
    const result = await remote.select(sessionId, id)
    return result.ok ? undefined : result.error.message
  }
  const settle = (sessionId: string) => {
    const staged = state.staged

    if (staged === undefined) return
    if (sessions.getSnapshot().byId[sessionId as SessionId]?.blank !== true) return
    void choose(sessionId, staged).then((failure) => {
      if (failure) publish({ error: failure })
    })
  }
  ;(ctx as unknown as { on(event: string, listener: () => void): void }).on('connection/reset', load)
  ctx.effect(() => (ctx.remote as unknown as { $on(event: string, listener: (ns: string) => void): () => void }).$on(
    'settings/document-updated',
    (ns) => {
      if (ns === 'agent-preset-registry') load()
    },
  ))
  if (developer) ctx.effect(() => developer.subscribe(project))
  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSnapshot: () => state,
    load,
    choose,
    settle,
  }
}
