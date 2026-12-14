/**
 * Adjusting the context windows of a route whose service says how large they may
 * be (Codex), and dsh's compaction on each of its models. A view lists the models
 * as dsh serves them, the window Codex uses by default and the largest it allows,
 * and the compaction settings of each; a change writes one model's window into
 * the route's settings and its compaction settings into compaction-basic's.
 *
 * Going back to the default removes what this wrote where the installed catalog
 * describes the model with Codex's default, and writes Codex's default otherwise:
 * a model the installed catalog does not describe would fall back to llm-pi-ai's
 * generic window.
 *
 * The ports are declared here: the models dsh serves, the service's limits, and
 * compaction-basic's configuration; the route's settings and the installed
 * catalog are the refresh's (sync.ts).
 */

import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { PiAiModelOverride, PiAiModelProfile, PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { COMPACTION_DEFAULTS, compactionPlan, type CompactionInput } from '../../shared/compaction.ts'
import {
  hasContextLimits, type ContextChange, type ContextOutcome, type ContextView, type LimitsStatus, type ModelCompaction, type ModelContext,
} from '../../shared/models.wire.ts'
import { Refusal } from '../kit/refusal.ts'
import type { CodexLimits } from './codex-limits.ts'
import { isRecord } from './entries.ts'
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

/** compaction-basic's configuration as the profile states it. */
export interface CompactionConfig {
  /** The raw configuration, `!!js` expressions unevaluated. */
  raw: Record<string, unknown>
  /** The profile runs compaction-basic inside each agent preset, with its defaults; nothing here writes those. */
  perPreset?: true
}

export interface CompactionSettings {
  /** The configuration, or undefined when the profile does not run compaction-basic. */
  read(): CompactionConfig | undefined
  /**
   * Write the next configuration, derived from the current one, if it is still `expected`.
   * @throws {WriteFailure} `conflict` when it changed, or as dsh refused it.
   */
  write(expected: string, next: (current: Record<string, unknown>) => Record<string, unknown>): Promise<void>
}

export interface ContextDependencies {
  served: ServedModels
  limits: ServiceLimits
  installed: InstalledCatalog
  settings: RouteSettings
  compaction: CompactionSettings
}

export interface ContextService {
  /** @throws {Refusal} `no-context-limits` for a route whose service sets no limits, `unsupported` for one pi-ai does not ship. */
  view(provider: string, signal: AbortSignal): Promise<ContextView>
  /** @throws {Refusal} for a change the model, its limits or compaction do not allow. */
  change(provider: string, change: ContextChange, signal: AbortSignal): Promise<ContextOutcome>
}

type Retain = CompactionInput['retain']

interface Policy {
  thresholdRatio?: number
  headroomTokens?: number
  retain?: Retain
}

/** Names a configuration, so a change can tell it was made against the one it finds. */
export function stampOf(raw: unknown): string {
  return createHash('sha256').update(JSON.stringify(raw ?? {})).digest('hex').slice(0, 32)
}

/** Whether an unevaluated `!!js` expression stands anywhere in a value. */
function hasExpression(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasExpression)
  if (!isRecord(node)) return false
  if (Object.keys(node).length === 1 && typeof node['__jsExpr'] === 'string') return true
  return Object.values(node).some(hasExpression)
}

function ratio(value: unknown): number | undefined {
  return typeof value === 'number' && value > 0 && value <= 1 ? value : undefined
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

function retainOf(raw: Record<string, unknown>): Retain | undefined {
  const tokens = count(raw['retainTokens'])
  if (tokens !== undefined) return { tokens }
  const share = ratio(raw['retainRatio'])
  return share === undefined ? undefined : { ratio: share }
}

function policyOf(raw: Record<string, unknown>, provider: string, model: string): Policy {
  const listed = Array.isArray(raw['modelPolicies']) ? raw['modelPolicies'] : []
  const own = listed.find(entry => isRecord(entry) && entry['provider'] === provider && entry['model'] === model)
  if (!isRecord(own)) return {}
  const thresholdRatio = ratio(own['thresholdRatio'])
  const headroomTokens = count(own['headroomTokens'])
  const retain = retainOf(own)
  return {
    ...thresholdRatio === undefined ? {} : { thresholdRatio },
    ...headroomTokens === undefined ? {} : { headroomTokens },
    ...retain === undefined ? {} : { retain },
  }
}

function globalsOf(raw: Record<string, unknown>): { thresholdRatio: number; headroomTokens: number; retain: Retain } {
  return {
    thresholdRatio: ratio(raw['thresholdRatio']) ?? COMPACTION_DEFAULTS.thresholdRatio,
    headroomTokens: count(raw['headroomTokens']) ?? COMPACTION_DEFAULTS.headroomTokens,
    retain: retainOf(raw) ?? { ratio: COMPACTION_DEFAULTS.retainRatio },
  }
}

/** The model's policy entry with one model's fields changed; null removes a field, and an entry with none left goes. */
function withPolicy(raw: Record<string, unknown>, provider: string, model: string, change: Pick<ContextChange, 'thresholdRatio' | 'headroomTokens'>): Record<string, unknown> {
  const policies = Array.isArray(raw['modelPolicies']) ? [...raw['modelPolicies'] as unknown[]] : []
  const index = policies.findIndex(entry => isRecord(entry) && entry['provider'] === provider && entry['model'] === model)
  const policy: Record<string, unknown> = index >= 0 ? { ...policies[index] as Record<string, unknown> } : { provider, model }
  for (const field of ['thresholdRatio', 'headroomTokens'] as const) {
    const value = change[field]
    if (value === null) delete policy[field]
    else if (value !== undefined) policy[field] = value
  }
  const own = Object.keys(policy).some(key => key !== 'provider' && key !== 'model')
  if (index >= 0) {
    if (own) policies[index] = policy
    else policies.splice(index, 1)
  } else if (own) {
    policies.push(policy)
  }
  const next = { ...raw }
  if (policies.length > 0) next['modelPolicies'] = policies
  else delete next['modelPolicies']
  return next
}

/** The window the route's settings state for a model, as written. */
function configuredWindow(profile: PiAiProviderProfile | undefined, model: string): number | undefined {
  const listed = profile?.models !== undefined && profile.models.length > 0
  const entry = listed ? profile.models!.find(item => item.id === model) : profile?.modelOverrides?.[model]
  return entry?.contextWindow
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
  function compactionState() {
    const config = deps.compaction.read()
    if (config === undefined) return undefined
    return { raw: config.raw, stamp: stampOf(config.raw), expression: hasExpression(config.raw), perPreset: config.perPreset === true, globals: globalsOf(config.raw) }
  }

  async function served(provider: string, signal: AbortSignal): Promise<ServedModel[]> {
    if (!hasContextLimits(provider)) throw new Refusal('no-context-limits', provider)
    if (deps.installed.route(provider) === undefined) throw new Refusal('unsupported', provider)
    return deps.served.list(provider, signal)
  }

  return {
    async view(provider, signal) {
      const [models, state, limits] = await Promise.all([served(provider, signal), deps.settings.read(provider), deps.limits.read(provider, signal)])
      const compaction = compactionState()
      return {
        provider,
        models: models.map((model): ModelContext => {
          const codex = limits.status === 'read' ? limits.limits.models.get(model.id) : undefined
          const locked = limits.status !== 'read' ? undefined
            : codex === undefined ? 'not-listed' as const
            : (codex.maxWindow ?? codex.defaultWindow) <= codex.defaultWindow ? 'fixed' as const
            : undefined
          const policy = compaction === undefined ? {} : policyOf(compaction.raw, provider, model.id)
          const own: ModelCompaction = {
            ...policy.thresholdRatio === undefined ? {} : { thresholdRatio: policy.thresholdRatio },
            ...policy.headroomTokens === undefined ? {} : { headroomTokens: policy.headroomTokens },
          }
          return {
            id: model.id,
            name: model.name,
            contextWindow: model.contextWindow,
            reservedOutput: model.reservedOutput,
            windowSet: configuredWindow(state.profile, model.id) !== undefined,
            ...codex === undefined ? {} : { codex },
            ...locked === undefined ? {} : { locked },
            compaction: own,
          }
        }),
        limits: limits.status === 'read' ? { status: 'read', clientVersion: limits.limits.clientVersion } : limits,
        revision: state.revision,
        firstWrite: state.firstWrite,
        ...state.blocked === undefined ? {} : { blocked: state.blocked },
        ...compaction === undefined ? {} : {
          compaction: {
            thresholdRatio: compaction.globals.thresholdRatio,
            headroomTokens: compaction.globals.headroomTokens,
            retain: compaction.globals.retain,
            stamp: compaction.stamp,
            ...compaction.perPreset ? { blocked: 'presets' as const } : compaction.expression ? { blocked: 'expression' as const } : {},
          },
        },
      }
    },

    async change(provider, change, signal) {
      const model = (await served(provider, signal)).find(item => item.id === change.model)
      if (model === undefined) throw new Refusal('unknown-model', change.model)
      const state = await deps.settings.read(provider)
      if (state.revision !== change.revision) return { status: 'stale' }
      const installed = deps.installed.route(provider)!.models.get(model.id)?.contextWindow

      // The window: where it goes, and what it becomes.
      let target: number | 'unset' | undefined
      let window = model.contextWindow
      if (change.contextWindow !== undefined) {
        const limits = await deps.limits.read(provider, signal)
        const codex = limits.status === 'read' ? limits.limits.models.get(model.id) : undefined
        if (change.contextWindow === null) {
          if (installed !== undefined && (codex === undefined || installed === codex.defaultWindow)) target = 'unset'
          else if (codex !== undefined) target = codex.defaultWindow
          else throw new Refusal('no-default', model.id)
        } else {
          if (limits.status !== 'read') throw new Refusal('limits-unknown', model.id)
          if (codex === undefined) throw new Refusal('window-locked', model.id)
          if (change.contextWindow > (codex.maxWindow ?? codex.defaultWindow)) throw new Refusal('window-too-large', model.id)
          target = change.contextWindow === installed ? 'unset' : change.contextWindow
        }
        window = target === 'unset' ? installed! : target
      }
      const fields = target === undefined ? undefined : windowFields(state.profile, model.id, target)

      // Compaction: the model's settings after the change, checked as compaction-basic checks them on the window it gets.
      const compaction = compactionState()
      const compacts = change.thresholdRatio !== undefined || change.headroomTokens !== undefined
      if (compacts && compaction === undefined) throw new Refusal('no-compaction')
      let nextRaw: Record<string, unknown> | undefined
      if (compaction !== undefined) {
        if (compacts) {
          if (compaction.perPreset) return { status: 'blocked', reason: 'compaction-presets' }
          if (compaction.expression) return { status: 'blocked', reason: 'compaction-expression' }
          if (change.stamp !== compaction.stamp) return { status: 'stale' }
          nextRaw = withPolicy(compaction.raw, provider, model.id, change)
          if (isDeepStrictEqual(nextRaw, compaction.raw)) nextRaw = undefined
        }
        const policy = policyOf(nextRaw ?? compaction.raw, provider, model.id)
        const plan = compactionPlan({
          contextWindow: window,
          reservedOutput: model.reservedOutput,
          thresholdRatio: policy.thresholdRatio ?? compaction.globals.thresholdRatio,
          headroomTokens: policy.headroomTokens ?? compaction.globals.headroomTokens,
          retain: policy.retain ?? compaction.globals.retain,
        })
        if (!plan.ok) throw new Refusal(`compaction-${plan.reason}`, model.id)
      }

      if (fields === undefined && nextRaw === undefined) return { status: 'unchanged' }
      if (fields !== undefined) {
        if (state.blocked !== undefined) return { status: 'blocked', reason: state.blocked }
        try {
          await deps.settings.write(provider, fields, state.revision)
        } catch (error) {
          if (!(error instanceof WriteFailure)) throw error
          return refusedWrite(error)
        }
      }
      if (nextRaw !== undefined) {
        try {
          await deps.compaction.write(compaction!.stamp, current => withPolicy(current, provider, model.id, change))
        } catch (error) {
          if (!(error instanceof WriteFailure)) throw error
          if (fields !== undefined) return { status: 'partial', detail: error.message }
          if (error.kind === 'expression') return { status: 'blocked', reason: 'compaction-expression' }
          if (error.kind === 'overridden') return { status: 'blocked', reason: 'overridden' }
          return refusedWrite(error)
        }
      }
      return { status: 'applied' }
    },
  }
}
