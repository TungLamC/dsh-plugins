/**
 * The quota row: the `betterProvidersQuota` Remote service the Models page calls
 * for subscription usage of pi-ai routes (tracker.ts), read through the provider
 * adapters (codex.ts, xai.ts, minimax.ts) with the stored sign-ins (accounts.ts)
 * or with the API key the route's requests carry (keys.ts).
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-settings'
import Schema from '@deepseek-ai/schemastery'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { Provider } from '@earendil-works/pi-ai'
import { minimaxProvider } from '@earendil-works/pi-ai/providers/minimax'
import { minimaxCnProvider } from '@earendil-works/pi-ai/providers/minimax-cn'
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex'
import { xaiProvider } from '@earendil-works/pi-ai/providers/xai'
import { PI_AI, SERVICE } from '../../shared/ids.ts'
import {
  hasQuota, QUOTA_PROVIDERS, QUOTA_REMOTE, REFRESH_SECONDS,
  type QuotaProvider, type QuotaView, type Redemption, type RedemptionOutcome,
} from '../../shared/quota.wire.ts'
import { grantsOf, providerOf, recordKey } from '../kit/pi-ai-record.ts'
import { guard, guardStream } from '../kit/refusal.ts'
import { registerHost } from '../kit/typert.ts'
import { createAccounts } from './accounts.ts'
import { codexQuota } from './codex.ts'
import type { Http } from './http.ts'
import { createKeyAccounts, piAiProfile, type KeyRoute } from './keys.ts'
import { isSubscriptionKey, minimaxQuota } from './minimax.ts'
import { createQuotaTracker, type Accounts, type QuotaAdapter, type QuotaTracker } from './tracker.ts'
import { xaiQuota } from './xai.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    betterProvidersQuota: BetterProvidersQuota
  }
}

export interface Config {
  /** Seconds between usage reads while a usage view is open; edited on the row's own page. */
  quotaRefreshSeconds: Volatile<number>
}

export const Config = Schema.object({
  quotaRefreshSeconds: Schema.natural().min(REFRESH_SECONDS.min).max(REFRESH_SECONDS.max).default(REFRESH_SECONDS.initial).volatile(),
})

/**
 * Every route the browser shows usage for: how its usage is read, and what with:
 * a sign-in, refreshed by its pi-ai provider, or an API key, sent where the pi-ai
 * provider's requests go and only when the provider reports usage for it.
 */
type QuotaRoute =
  | { adapter(http: Http): QuotaAdapter; signIn(): Provider }
  | { adapter(http: Http): QuotaAdapter; key: { provider(): Provider; accepts(key: string): boolean } }

const ROUTES: Readonly<Record<QuotaProvider, QuotaRoute>> = {
  'openai-codex': { adapter: codexQuota, signIn: openaiCodexProvider },
  xai: { adapter: xaiQuota, signIn: xaiProvider },
  'minimax-cn': { adapter: minimaxQuota, key: { provider: minimaxCnProvider, accepts: isSubscriptionKey } },
  minimax: { adapter: minimaxQuota, key: { provider: minimaxProvider, accepts: isSubscriptionKey } },
}

/** The routes read with an API key, with the endpoint their pi-ai provider ships. */
function keyRoutes(): Record<string, KeyRoute> {
  return Object.fromEntries(QUOTA_PROVIDERS.flatMap((provider) => {
    const route = ROUTES[provider]
    return 'key' in route ? [[provider, { baseUrl: route.key.provider().baseUrl, accepts: route.key.accepts }]] : []
  }))
}

export default class BetterProvidersQuota extends TypertRemoteService {
  static inject = [SERVICE.main, 'typert', 'credentials']
  static Config = Config

  private readonly tracker: QuotaTracker

  constructor(ctx: Context, config: Config) {
    super(ctx, SERVICE.quota)
    registerHost(ctx, QUOTA_REMOTE)
    // The global fetch, so dsh's NODE_USE_ENV_PROXY applies.
    const http: Http = { fetch: (input, init) => globalThis.fetch(input, init), now: () => Date.now() }
    const signIns = createAccounts({
      grants: grantsOf(ctx.credentials),
      provider: (id) => {
        const route = hasQuota(id) ? ROUTES[id] : undefined
        return route !== undefined && 'signIn' in route ? route.signIn() : undefined
      },
    })
    const routes = keyRoutes()
    const keys = createKeyAccounts({
      routes,
      // The settings service is there wherever the Models page is; without it no key route has a profile.
      profile: provider => piAiProfile(ctx.get('settings'), provider),
      // llm-pi-ai accepted the profile, so the name is a reference.
      resolveRef: async ref => (await ctx.credentials.resolve(ref as CredentialRef))?.value,
      readRecord: provider => ctx.credentials.readRecord(recordKey(provider)),
    })
    const byKey = (provider: string): boolean => Object.hasOwn(routes, provider)
    const accounts: Accounts = {
      identity: provider => (byKey(provider) ? keys : signIns).identity(provider),
      resolve: (provider, signal) => (byKey(provider) ? keys : signIns).resolve(provider, signal),
    }
    this.tracker = createQuotaTracker({
      accounts,
      adapters: Object.fromEntries(QUOTA_PROVIDERS.map(provider => [provider, ROUTES[provider].adapter(http)])),
      interval: () => config.quotaRefreshSeconds.get(),
    })
    const keysChanged = (): void => { for (const provider of Object.keys(routes)) this.tracker.credentialsChanged(provider) }
    ctx.on('credentials/record-updated', (key) => {
      const provider = providerOf(String(key))
      if (provider !== undefined) this.tracker.credentialsChanged(provider)
    })
    // A key route's key is the value of the reference its profile names, and its profile can name another.
    ctx.on('credentials/reference-updated', keysChanged)
    ctx.on('settings/document-updated', (ns) => { if (ns === PI_AI) keysChanged() })
    ctx.on('loader/volatile-update', () => { this.tracker.intervalChanged() })
    ctx.effect(() => () => { this.tracker.dispose() }, 'better-providers-quota: usage reads')
  }

  @Remote({ mode: 'stream' })
  async *watch(provider: string, signal: AbortSignal): AsyncIterable<QuotaView> {
    yield* guardStream(() => this.tracker.watch(provider, signal))
  }

  @Remote
  async redeem(provider: string, redemption: Redemption): Promise<RedemptionOutcome> {
    return guard(() => this.tracker.redeem(provider, redemption))
  }
}
