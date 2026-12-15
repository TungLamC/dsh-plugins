/**
 * Adjusting the context windows of a route whose service says how large they may
 * be (Codex). A view lists the models as dsh serves them beside the window Codex
 * uses by default and the largest it allows; a change writes one model's window
 * into the route's settings, in its own list when it has one and as an override
 * otherwise.
 *
 * Going back to the default removes what this wrote where the installed catalog
 * describes the model with Codex's default, and writes Codex's default otherwise:
 * a model the installed catalog does not describe would fall back to llm-pi-ai's
 * generic window.
 *
 * The ports are declared here: the models dsh serves and the service's limits; the
 * route's settings and the installed catalog are the refresh's (sync.ts).
 */

import { isDeepStrictEqual } from 'node:util'
import type { PiAiModelOverride, PiAiModelProfile, PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { compactionPoint } from '../../shared/compaction.ts'
import { hasContextLimits, type ContextChange, type ContextOutcome, type ContextView, type LimitsStatus, type ModelContext } from '../../shared/models.wire.ts'
import { Refusal } from '../kit/refusal.ts'
import type { CodexLimits } from './codex-limits.ts'
import { refusedWrite, WriteFailure, type InstalledCatalog, type RouteFields, type RouteSettings } from './sync.ts'

/** One model as dsh serves it. */
export interface ServedModel {
  id: string
  name: string
  contextWindow: number
  /** The output cap dsh's compaction reserves for its requests; 0 when none is configured. */
  reservedOutput: number
}

export interface ServedModels {
  /** The route's models in dsh's order. */
  list(provider: string, signal: AbortSignal): Promise<ServedModel[]>
}

export type LimitsRead = { status: 'read'; limits: CodexLimits } | Exclude<LimitsStatus, { status: 'read' }>

export interface ServiceLimits {
  /** The limits the route's service sets for the signed-in account. */
  read(provider: string, signal: AbortSignal): Promise<LimitsRead>
}

export interface ContextDependencies {
  served: ServedModels
  limits: ServiceLimits
  installed: InstalledCatalog
  settings: RouteSettings
}

export interface ContextService {
  /** @throws {Refusal} `no-context-limits` for a route whose service sets no limits, `unsupported` for one pi-ai does not ship. */
  view(provider: string, signal: AbortSignal): Promise<ContextView>
  /** @throws {Refusal} for a window the model or its limits do not allow. */
  change(provider: string, change: ContextChange, signal: AbortSignal): Promise<ContextOutcome>
}

/** Whether the route's settings state a window for a model. */
function windowSet(profile: PiAiProviderProfile | undefined, model: string): boolean {
  const listed = profile?.models !== undefined && profile.models.length > 0
  const entry = listed ? profile.models!.find(item => item.id === model) : profile?.modelOverrides?.[model]
  return entry?.contextWindow !== undefined
}

/** The route's fields with one model's window set, or removed; undefined when nothing changes. */
function windowFields(profile: PiAiProviderProfile | undefined, model: string, target: number | 'unset'): RouteFields | undefined {
  const place = <T extends PiAiModelOverride>(entry: T): T => {
    const next = { ...entry }
    if (target === 'unset') delete next.contextWindow
    else next.contextWindow = target
    return next
  }
  if (profile?.models !== undefined && profile.models.length > 0) {
    const models: PiAiModelProfile[] = profile.models.map(entry => entry.id === model ? place(entry) : entry)
    return isDeepStrictEqual(models, profile.models) ? undefined : { models }
  }
  const before = profile?.modelOverrides ?? {}
  const overrides: Record<string, PiAiModelOverride> = { ...before }
  const own = place(overrides[model] ?? {})
  if (Object.keys(own).length > 0) overrides[model] = own
  else delete overrides[model]
  if (isDeepStrictEqual(overrides, before)) return undefined
  return { modelOverrides: Object.keys(overrides).length > 0 ? overrides : null }
}

export function createContextService(deps: ContextDependencies): ContextService {
  async function served(provider: string, signal: AbortSignal): Promise<ServedModel[]> {
    if (!hasContextLimits(provider)) throw new Refusal('no-context-limits', provider)
    if (deps.installed.route(provider) === undefined) throw new Refusal('unsupported', provider)
    return deps.served.list(provider, signal)
  }

  return {
    async view(provider, signal) {
      const [models, state, limits] = await Promise.all([served(provider, signal), deps.settings.read(provider), deps.limits.read(provider, signal)])
      return {
        provider,
        models: models.map((model): ModelContext => {
          const codex = limits.status === 'read' ? limits.limits.models.get(model.id) : undefined
          const locked = limits.status !== 'read' ? undefined
            : codex === undefined ? 'not-listed' as const
            : (codex.maxWindow ?? codex.defaultWindow) <= codex.defaultWindow ? 'fixed' as const
            : undefined
          return {
            id: model.id,
            name: model.name,
            contextWindow: model.contextWindow,
            reservedOutput: model.reservedOutput,
            windowSet: windowSet(state.profile, model.id),
            ...codex === undefined ? {} : { codex },
            ...locked === undefined ? {} : { locked },
          }
        }),
        limits: limits.status === 'read' ? { status: 'read', clientVersion: limits.limits.clientVersion } : limits,
        revision: state.revision,
        firstWrite: state.firstWrite,
        ...state.blocked === undefined ? {} : { blocked: state.blocked },
      }
    },

    async change(provider, change, signal) {
      const model = (await served(provider, signal)).find(item => item.id === change.model)
      if (model === undefined) throw new Refusal('unknown-model', change.model)
      const state = await deps.settings.read(provider)
      if (state.revision !== change.revision) return { status: 'stale' }
      const installed = deps.installed.route(provider)!.models.get(model.id)?.contextWindow
      const limits = await deps.limits.read(provider, signal)
      const codex = limits.status === 'read' ? limits.limits.models.get(model.id) : undefined

      let target: number | 'unset'
      if (change.contextWindow === null) {
        if (installed !== undefined && (codex === undefined || installed === codex.defaultWindow)) target = 'unset'
        else if (codex !== undefined) target = codex.defaultWindow
        else throw new Refusal('no-default', model.id)
      } else {
        if (limits.status !== 'read') throw new Refusal('limits-unknown', model.id)
        if (codex === undefined) throw new Refusal('window-locked', model.id)
        if (change.contextWindow > (codex.maxWindow ?? codex.defaultWindow)) throw new Refusal('window-too-large', model.id)
        if (!compactionPoint(change.contextWindow, model.reservedOutput).ok) throw new Refusal('window-too-small', model.id)
        target = change.contextWindow === installed ? 'unset' : change.contextWindow
      }

      const fields = windowFields(state.profile, model.id, target)
      if (fields === undefined) return { status: 'unchanged' }
      if (state.blocked !== undefined) return { status: 'blocked', reason: state.blocked }
      try {
        await deps.settings.write(provider, fields, state.revision)
      } catch (error) {
        if (!(error instanceof WriteFailure)) throw error
        return refusedWrite(error)
      }
      return { status: 'applied' }
    },
  }
}
