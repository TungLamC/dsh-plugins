/**
 * The models row: the `betterProvidersModels` Remote service the Models page calls
 * to refresh a built-in pi-ai route's model list (sync.ts) from the newest
 * (newest.ts) of pi.dev's catalog (pi-dev.ts) and the latest npm release's
 * (npm.ts) against the catalog dsh serves (local.ts), or to reset it to that
 * catalog (reset.ts), writing the route's settings (settings.ts). Both need this
 * plugin to load dsh's own pi-ai: another copy may ship another catalog.
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { SERVICE } from '../../shared/ids.ts'
import { MODELS_REMOTE, type ApplyOutcome, type CatalogChoice, type CatalogPreview, type ResetPreview } from '../../shared/models.wire.ts'
import { nodeLocator, piAiIdentity } from '../kit/pi-ai-identity.ts'
import { guard, Refusal } from '../kit/refusal.ts'
import { registerHost } from '../kit/typert.ts'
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
  static inject = [SERVICE.main, 'typert', 'settings']

  /** Undefined when this plugin loads another pi-ai than dsh does. */
  private readonly parts: { sync: CatalogSync; reset: CatalogReset } | undefined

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
    this.parts = {
      sync: createCatalogSync({ remote, installed, settings }),
      reset: createCatalogReset({ installed, settings }),
    }
  }

  private running(): { sync: CatalogSync; reset: CatalogReset } {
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
}
