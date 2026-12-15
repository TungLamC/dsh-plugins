/**
 * Resetting a built-in pi-ai route to the model list dsh ships. A refresh gives the
 * route a `models` list of its own, which replaces the installed catalog for the
 * route whatever pi-ai dsh installs later. A reset removes that list, and the
 * output capability a refresh states beside it for the models it described, so the
 * route serves the installed catalog again and follows it from then on. A preview
 * says what that changes; it applies only while the route's settings are as they
 * were when it was made.
 */

import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import type { PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import type { ApplyOutcome, PreviewModel, ResetPreview } from '../../shared/models.wire.ts'
import { Refusal } from '../kit/refusal.ts'
import { previewStore } from './previews.ts'
import { refusedWrite, WriteFailure, type InstalledCatalog, type RouteFields, type RouteSettings } from './sync.ts'

export interface ResetDependencies {
  installed: InstalledCatalog
  settings: RouteSettings
  now?(): number
  newId?(): string
}

export interface CatalogReset {
  /**
   * Compare the route with the built-in list.
   * @throws {Refusal} `unsupported` for a route the installed catalog has no chat model for.
   */
  preview(provider: string): Promise<ResetPreview>
  /** Remove the route's own list, as a preview proposes. */
  apply(previewId: string): Promise<ApplyOutcome>
}

interface Snapshot {
  provider: string
  /** The route's profile the preview was made against. */
  profile?: PiAiProviderProfile
}

export function createCatalogReset(deps: ResetDependencies): CatalogReset {
  const newId = deps.newId ?? randomUUID
  const previews = previewStore<Snapshot>(deps.now ?? Date.now)

  return {
    async preview(provider) {
      const installed = deps.installed.route(provider)
      if (installed === undefined) throw new Refusal('unsupported', provider)
      const state = await deps.settings.read(provider)
      const own = state.profile?.models ?? []
      const listed = new Set(own.map(entry => entry.id))

      const dropped: PreviewModel[] = []
      const replaced: PreviewModel[] = []
      const unchanged: PreviewModel[] = []
      for (const entry of own) {
        const known = installed.models.get(entry.id)
        const model = { id: entry.id, name: entry.name ?? known?.name ?? entry.id }
        if (known === undefined) dropped.push(model)
        // An entry stating more than its id reshapes the model the catalog describes.
        else if (Object.keys(entry).length > 1) replaced.push(model)
        else unchanged.push(model)
      }
      const restored = own.length === 0 ? [] : [...installed.models].filter(([id]) => !listed.has(id)).map(([id, model]) => ({ id, name: model.name }))
      const capability = own.length === 0 ? undefined : state.profile?.defaultMaxTokens

      const id = newId()
      previews.hold(id, { provider, ...state.profile === undefined ? {} : { profile: structuredClone(state.profile) } })
      return {
        id, provider, listed: own.length > 0, restored, dropped, replaced, unchanged,
        ...capability === undefined ? {} : { defaultMaxTokens: capability },
        firstWrite: state.firstWrite,
        ...state.blocked === undefined ? {} : { blocked: state.blocked },
      }
    },

    async apply(previewId) {
      const snapshot = previews.held(previewId)
      if (snapshot === undefined) return { status: 'expired' }
      const state = await deps.settings.read(snapshot.provider)
      if (!isDeepStrictEqual(state.profile, snapshot.profile)) {
        previews.drop(previewId)
        return { status: 'stale' }
      }
      const profile = state.profile
      if (profile?.models === undefined || profile.models.length === 0) return { status: 'unchanged' }
      if (state.blocked !== undefined) return { status: 'blocked', reason: state.blocked }
      const fields: RouteFields = {
        models: null,
        // It sizes only models a route lists, and the list goes.
        ...profile.defaultMaxTokens === undefined ? {} : { defaultMaxTokens: null },
      }
      try {
        await deps.settings.write(snapshot.provider, fields, state.revision)
      } catch (error) {
        if (!(error instanceof WriteFailure)) throw error
        const outcome = refusedWrite(error)
        if (outcome.status === 'stale') previews.drop(previewId)
        return outcome
      }
      previews.drop(previewId)
      return { status: 'applied' }
    },
  }
}
