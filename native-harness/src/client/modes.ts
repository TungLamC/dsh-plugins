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
 *
 * What the menu offers is what dsh's own chip offers. The Host's roster already
 * leaves out hidden modes, and legacy ones while their switch is off; it names
 * those under `unavailable`, for sessions that still run one. Chat is the
 * exception: the Host always lists it, and the page shows it when it is the
 * default or the `ui-agent-preset` settings enable it.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { AgentPresetRoster, BuiltInPresetCopyKey, PresetDisplaySource } from '@deepseek-ai/dsh-agent-preset-registry/types'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { harnessOfPreset, type HarnessId } from '../shared/types.ts'
import type { Observed } from './observed.ts'

export interface ModeOption {
  id: string
  name: string
  description?: string
  /** The native harness that runs it; absent for dsh's own loop. */
  harness?: HarnessId
}

export interface ModesState {
  options: readonly ModeOption[]
  /** The mode the Host gives a session that names none, for a screen with no session; empty when it has no default. */
  fallback: string
  /** A pick waiting for a session. */
  staged?: string
  error?: string
}

export interface Modes extends Observed<ModesState> {
  load(): void
  /** How a mode is shown, whether or not the menu offers it: a session may run one that is hidden or gone. */
  display(id: string): ModeOption
  /** Pick a mode for the current blank session, or stage it when there is none. Resolves to a failure text. */
  choose(sessionId: string | undefined, id: string): Promise<string | undefined>
  /** Hand a staged pick to a blank session that became current. */
  settle(sessionId: string): void
}

/** The same kind runs on the same engine: dsh's loop, or one particular harness. */
export const sameKind = (a: string | undefined, b: string | undefined): boolean => harnessOfPreset(a) === harnessOfPreset(b)

/**
 * Built-in presets publish no display copy; dsh's own locale names them
 * (`presetDisplayText` in dsh-agent-preset-registry). Keys dsh drops fail the type check.
 */
const BUILT_IN: ReadonlyMap<string, readonly [name: BuiltInPresetCopyKey, description: BuiltInPresetCopyKey]> = new Map([
  ['standard', ['presetStandardName', 'presetStandardDescription']],
  ['chat', ['presetChatName', 'presetChatDescription']],
  ['ptc', ['presetAgentName', 'presetAgentDescription']],
  ['minimal', ['presetMinimalName', 'presetMinimalDescription']],
])
const CHAT = 'chat'

/** dsh's settings form of its mode picker (`configForms.get('ui-agent-preset')`), as far as this reads it. */
type ChatForm = Observed<{ value?: { chatEnabled?: boolean } | undefined }>
type RemoteResult<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string } }
interface PresetRemote {
  list(): Promise<RemoteResult<AgentPresetRoster>>
  select(sessionId: string, id: string): Promise<RemoteResult<string>>
}
interface SessionList {
  getSnapshot(): { byId: Record<string, { blank?: boolean; projectionValues?: { agentPreset?: unknown } } | undefined> }
}
/** The page's services this reads. */
interface Page {
  remote: { agentPresets: PresetRemote; $on(event: string, listener: (ns: string) => void): () => void }
  sessions: { list: SessionList }
  locale: { bind(ns: string): (key: BuiltInPresetCopyKey) => string }
  on(event: string, listener: () => void): void
}

export function createModes(ctx: Context, startSession: (agentPreset: string) => void): Modes {
  const page = ctx as unknown as Page
  const remote = page.remote.agentPresets
  const sessions = page.sessions.list
  const builtIn = (key: BuiltInPresetCopyKey) => page.locale.bind('settings.agentPreset')(key)
  let chat: ChatForm | undefined
  let roster: AgentPresetRoster = { presets: [] }
  let state: ModesState = { options: [], fallback: '' }
  let generation = 0
  const listeners = new Set<() => void>()
  const publish = (patch: Partial<ModesState>) => {
    state = { ...state, ...patch }
    for (const listener of listeners) listener()
  }
  const optionOf = (preset: PresetDisplaySource): ModeOption => {
    // A declaration that names itself owns its copy, whatever its id.
    const keys = preset.name === undefined ? BUILT_IN.get(preset.id) : undefined
    const name = keys ? builtIn(keys[0]) : (preset.name ?? preset.id)
    const description = keys ? builtIn(keys[1]) : preset.description
    const harness = harnessOfPreset(preset.id)
    return { id: preset.id, name, ...(description ? { description } : {}), ...(harness ? { harness } : {}) }
  }
  const project = () => {
    const { presets, legacyEnabled, legacyIds } = roster
    // Only dsh's own Chat follows the switch; a preset that takes the id and names itself is an ordinary one.
    const hidden = presets.find((preset) => preset.id === CHAT && preset.name === undefined && !preset.isDefault && chat?.getSnapshot().value?.chatEnabled !== true)
    const options = presets.filter((preset) => preset !== hidden && preset.broken === undefined).map(optionOf)
    const fallback = presets.find((preset) => preset.isDefault)?.id ?? ''
    // A mode switched off while its pick waits for a session is not picked any more.
    const { staged } = state
    const withdrawn = staged !== undefined && ((hidden && staged === CHAT) || (legacyEnabled === false && legacyIds?.includes(staged)))
    publish({ options, fallback, ...(withdrawn ? { staged: undefined } : {}) })
  }
  const display = (id: string): ModeOption => {
    const { presets, unavailable } = roster
    // `unavailable` is keyed by the recorded id, which can stand for another preset (`cordis` runs as `standard`).
    const source = presets.find((preset) => preset.id === id) ?? (unavailable && Object.hasOwn(unavailable, id) ? unavailable[id] : undefined)
    return optionOf(source ?? { id })
  }
  const load = () => {
    const mine = ++generation
    void remote
      .list()
      .then((result) => {
        if (mine !== generation) return
        if (!result.ok) {
          // Without the preset service every session runs the host composition: nothing to pick.
          roster = { presets: [] }
          if (result.error.code !== 'gateway/invocation-unavailable') publish({ error: result.error.message })
        } else roster = result.value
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
    void choose(sessionId, staged).then(
      (failure) => {
        if (failure) publish({ error: failure })
      },
      (error: unknown) => publish({ error: error instanceof Error ? error.message : String(error) }),
    )
  }
  page.on('connection/reset', load)
  ctx.effect(() =>
    page.remote.$on('settings/document-updated', (ns) => {
      if (ns === 'agent-preset-registry') load()
    }),
  )
  // Optional, and it may come after this: without the settings service Chat shows only as the default.
  ctx.inject(['configForms'], (scope) => {
    const form = (scope as unknown as { configForms: { get(entry: string): ChatForm } }).configForms.get('ui-agent-preset')
    chat = form
    scope.effect(() => {
      const off = form.subscribe(project)
      return () => {
        off()
        chat = undefined
      }
    })
    project()
  })
  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSnapshot: () => state,
    load,
    display,
    choose,
    settle,
  }
}
