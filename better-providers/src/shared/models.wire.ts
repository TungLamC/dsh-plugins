/**
 * The models row's Remote contract: refresh a built-in pi-ai route's model list
 * from the newest pi-ai catalog, or reset it to the list dsh ships. A preview lists
 * what changes; applying it writes the route's settings.
 */

import { z } from 'zod'
import type { RemoteResult, TypertRemoteNamespace } from '@deepseek-ai/dsh-typert-protocol'
import { MODULE, modelId, providerId, SERVICE } from './ids.ts'
import { defineRemote } from './remote.ts'

/** Where a route's models are read from: `https://<source>/<route>` answers pi-ai's newest catalog of it. */
export const CATALOG_SOURCE = 'pi.dev/api/models/providers'

export interface PreviewModel {
  id: string
  name: string
}

export interface AddedModel extends PreviewModel {
  /** The installed catalog describes it, so it keeps everything the catalog knows. */
  inherited: boolean
}

/** Why a model of the newest catalog cannot be added to the route. */
export type SkipReason = 'api' | 'endpoint' | 'invalid'

export interface SkippedModel {
  id: string
  name?: string
  reason: SkipReason
}

/** Why the route's settings cannot be written from here. */
export type WriteBlock = 'expression' | 'overridden'

export interface CatalogPreview {
  /** Names this preview when it is applied. */
  id: string
  provider: string
  /** In the newest catalog, not on the route. */
  added: AddedModel[]
  /** On the route, gone from the newest catalog. */
  removed: PreviewModel[]
  unchanged: PreviewModel[]
  skipped: SkippedModel[]
  /** No settings of this profile hold providers yet: writing copies every shared route into the profile. */
  firstWrite: boolean
  blocked?: WriteBlock
}

/** Which of a preview's changes to make: the added models to add and the removed ones to keep. */
export interface CatalogChoice {
  add: string[]
  keep: string[]
}

/** What resetting a route to the built-in list changes. */
export interface ResetPreview {
  /** Names this preview when it is applied. */
  id: string
  provider: string
  /** The route has a list of its own to remove; false leaves nothing to reset. */
  listed: boolean
  /** In the built-in list, not on the route: served again. */
  restored: PreviewModel[]
  /** On the route, not in the built-in list: no longer served. */
  dropped: PreviewModel[]
  /** On the route with settings of its own, and in the built-in list: served as the built-in list describes it. */
  replaced: PreviewModel[]
  /** On the route by id alone, and in the built-in list. */
  unchanged: PreviewModel[]
  /** The output capability stated beside the list, removed with it. */
  defaultMaxTokens?: number
  /** No settings of this profile hold providers yet: writing copies every shared route into the profile. */
  firstWrite: boolean
  blocked?: WriteBlock
}

export type ApplyOutcome =
  | { status: 'applied' }
  /** The choice leaves the route as it is, or the route has no list to reset; nothing was written. */
  | { status: 'unchanged' }
  /** The route changed since the preview, or the preview is gone: preview again. */
  | { status: 'stale' }
  | { status: 'expired' }
  | { status: 'blocked'; reason: WriteBlock }
  /** dsh refused the new settings; `detail` is its message. */
  | { status: 'rejected'; detail: string }

/** Reasons a models request is refused (the bad-request message). */
export type ModelsRefusal =
  | 'bad-provider' | 'unsupported' | 'pi-ai-mismatch' | 'bad-choice'
  | 'catalog-unreachable' | 'catalog-unknown' | 'catalog-invalid'

const ids = z.array(modelId).max(1000)

export const MODELS_REMOTE = defineRemote(MODULE.models, SERVICE.models, {
  preview: { params: [['provider', providerId]], signal: true },
  apply: { params: [['previewId', z.uuid()], ['choice', z.strictObject({ add: ids, keep: ids })]] },
  previewReset: { params: [['provider', providerId]] },
  applyReset: { params: [['previewId', z.uuid()]] },
})

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteMap {
    /** Compare the route with the newest catalog. */
    'betterProvidersModels/preview': (provider: string, signal?: AbortSignal) => Promise<RemoteResult<CatalogPreview>>
    'betterProvidersModels/apply': (previewId: string, choice: CatalogChoice) => Promise<RemoteResult<ApplyOutcome>>
    /** Compare the route with the built-in list it would go back to. */
    'betterProvidersModels/previewReset': (provider: string) => Promise<RemoteResult<ResetPreview>>
    'betterProvidersModels/applyReset': (previewId: string) => Promise<RemoteResult<ApplyOutcome>>
  }
  interface TypertRemoteNamespaceMap {
    betterProvidersModels: TypertRemoteNamespace<'betterProvidersModels'>
  }
}

/** The browser-side handle of the namespace. */
export type ModelsRemote = TypertRemoteNamespace<'betterProvidersModels'>
