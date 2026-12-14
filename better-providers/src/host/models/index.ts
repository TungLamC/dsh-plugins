/**
 * The models row: the `betterProvidersModels` Remote service the Models page calls
 * to refresh a built-in pi-ai route's model list (sync.ts) from the newest
 * (newest.ts) of pi.dev's catalog (pi-dev.ts) and the latest npm release's
 * (npm.ts) against the catalog dsh serves (local.ts), or to reset it to that
 * catalog (reset.ts), writing the route's settings (settings.ts). Both need this
 * plugin to load dsh's own pi-ai: another copy may ship another catalog.
 *
 * On the Codex route it also adjusts each model's context window within what
 * Codex allows the signed-in account (codex-limits.ts), and dsh's compaction on
 * it (context.ts, compaction-settings.ts).
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-settings'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex'
import { SERVICE } from '../../shared/ids.ts'
import {
  MODELS_REMOTE, type ApplyOutcome, type CatalogChoice, type CatalogPreview, type ContextChange, type ContextOutcome, type ContextView, type ResetPreview,
} from '../../shared/models.wire.ts'
import { nodeLocator, piAiIdentity } from '../kit/pi-ai-identity.ts'
import { grantsOf } from '../kit/pi-ai-record.ts'
import { guard, Refusal } from '../kit/refusal.ts'
import { createSignIns } from '../kit/sign-ins.ts'
import { registerHost } from '../kit/typert.ts'
import { codexLimits, LimitsFailure } from './codex-limits.ts'
import { compactionSettings, type ConfigEditor } from './compaction-settings.ts'
import { createContextService, type ContextService, type LimitsRead, type ServedModel } from './context.ts'
import { installedCatalog } from './local.ts'
import { newestCatalog } from './newest.ts'
import { npmCatalog } from './npm.ts'
import { piDevCatalog } from './pi-dev.ts'
import { createCatalogReset, type CatalogReset } from './reset.ts'
import { routeSettings, type ConfigEntries } from './settings.ts'
import { createCatalogSync, type CatalogSync } from './sync.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    betterProvidersModels: BetterProvidersModels
  }
}

export default class BetterProvidersModels extends TypertRemoteService {
  static inject = [SERVICE.main, 'typert', 'settings', 'llm', 'credentials']

  /** Undefined when this plugin loads another pi-ai than dsh does. */
  private readonly parts: { sync: CatalogSync; reset: CatalogReset; context: ContextService } | undefined

  constructor(ctx: Context) {
    super(ctx, SERVICE.models)
    registerHost(ctx, MODELS_REMOTE)
    const identity = piAiIdentity(nodeLocator(specifier => import.meta.resolve(specifier)))
    if (!identity.shared) {
      ctx.logger.warn('better-providers-models: model refresh and reset are off because this plugin does not load dsh\'s pi-ai (%s)', identity.detail)
      this.parts = undefined
      return
    }
    const installed = installedCatalog()
    // The settings service writes through the configuration editor, so it is there whenever settings is.
    const settings = routeSettings({ settings: ctx.settings, editor: ctx.get('configEditor') as ConfigEntries })
    // The global fetch, so dsh's NODE_USE_ENV_PROXY applies.
    const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init)
    const remote = newestCatalog([['pi.dev', piDevCatalog(fetch)], ['npm', npmCatalog(fetch)]], (source, provider, error) => {
      ctx.logger.warn('better-providers-models: the %s catalog of %s could not be read (%s); using the other', source, provider, error instanceof Error ? error.message : String(error))
    })
    const signIns = createSignIns({
      grants: grantsOf(ctx.credentials),
      provider: id => id === 'openai-codex' ? openaiCodexProvider() : undefined,
      fail: code => new LimitsFailure(code === 'refresh-failed' ? 'auth-expired' : 'unreachable'),
    })
    const limits = codexLimits({ fetch })
    this.parts = {
      sync: createCatalogSync({ remote, installed, settings }),
      reset: createCatalogReset({ installed, settings }),
      context: createContextService({
        installed,
        settings,
        compaction: compactionSettings(ctx.get('configEditor') as ConfigEditor | undefined),
        served: {
          async list(provider, signal) {
            const listed = await ctx.llm.listModels(provider)
            const served: ServedModel[] = []
            for (const model of listed) {
              // A model llm-pi-ai cannot describe is not one whose window can be set.
              const info = await ctx.llm.resolveModelInfo(provider, model.id, signal).catch(() => undefined)
              if (info?.context === undefined) continue
              served.push({ id: model.id, name: model.name, contextWindow: info.context.contextWindow, reservedOutput: info.defaultMaxTokens ?? 0 })
            }
            return served
          },
        },
        limits: {
          async read(provider, signal): Promise<LimitsRead> {
            try {
              const auth = await signIns.resolve(provider, signal)
              if (auth === undefined) return { status: 'signed-out' }
              return { status: 'read', limits: await limits.read(auth, signal) }
            } catch (error) {
              signal.throwIfAborted()
              if (error instanceof LimitsFailure) return { status: 'failed', reason: error.code }
              throw error
            }
          },
        },
      }),
    }
  }

  private running(): { sync: CatalogSync; reset: CatalogReset; context: ContextService } {
    if (this.parts === undefined) throw new Refusal('pi-ai-mismatch')
    return this.parts
  }

  @Remote
  async preview(provider: string, signal: AbortSignal): Promise<CatalogPreview> {
    return guard(() => this.running().sync.preview(provider, signal))
  }

  @Remote
  async apply(previewId: string, choice: CatalogChoice): Promise<ApplyOutcome> {
    return guard(() => this.running().sync.apply(previewId, choice))
  }

  @Remote
  async previewReset(provider: string): Promise<ResetPreview> {
    return guard(() => this.running().reset.preview(provider))
  }

  @Remote
  async applyReset(previewId: string): Promise<ApplyOutcome> {
    return guard(() => this.running().reset.apply(previewId))
  }

  @Remote
  async context(provider: string, signal: AbortSignal): Promise<ContextView> {
    return guard(() => this.running().context.view(provider, signal))
  }

  @Remote
  async setContext(provider: string, change: ContextChange): Promise<ContextOutcome> {
    return guard(() => this.running().context.change(provider, change, new AbortController().signal))
  }
}
