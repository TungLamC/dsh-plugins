import { describe, expect, it } from 'vitest'
import type { PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import type { ResetPreview } from '../../../src/shared/models.wire.ts'
import { Refusal } from '../../../src/host/kit/refusal.ts'
import { createCatalogReset } from '../../../src/host/models/reset.ts'
import { WriteFailure, type InstalledCatalog, type RouteFields, type RouteSettings, type RouteState } from '../../../src/host/models/sync.ts'

/** An installed catalog of one route, `r`, serving `a`, `b` and `c`. */
const installed: InstalledCatalog = {
  route: provider => provider !== 'r' ? undefined : { models: new Map(['a', 'b', 'c'].map(id => [id, { name: `Installed ${id}` }])) },
}

/** Settings held in memory, with a revision every write moves; `refuse` makes the next write fail. */
function memory(providers: Record<string, PiAiProviderProfile> = {}, state: Partial<Pick<RouteState, 'firstWrite' | 'blocked'>> = {}) {
  const held = { providers: structuredClone(providers), revision: 0, writes: [] as { provider: string; fields: RouteFields; revision: number }[] }
  let refusal: WriteFailure | undefined
  const settings: RouteSettings = {
    async read(provider) {
      const profile = Object.hasOwn(held.providers, provider) ? structuredClone(held.providers[provider]) : undefined
      return { ...profile === undefined ? {} : { profile }, revision: held.revision, firstWrite: state.firstWrite ?? true, ...state.blocked === undefined ? {} : { blocked: state.blocked } }
    },
    async write(provider, fields, revision) {
      held.writes.push({ provider, fields: structuredClone(fields), revision })
      if (refusal !== undefined) {
        const error = refusal
        refusal = undefined
        throw error
      }
      if (revision !== held.revision) throw new WriteFailure('conflict')
      const profile: Record<string, unknown> = { ...held.providers[provider] }
      for (const [field, value] of Object.entries(fields)) {
        if (value === null) delete profile[field]
        else profile[field] = value
      }
      held.providers[provider] = profile as PiAiProviderProfile
      held.revision += 1
    },
  }
  return {
    settings, held,
    refuse(failure: WriteFailure) { refusal = failure },
    /** Another editor changes the settings. */
    edit(provider: string, profile: PiAiProviderProfile) {
      held.providers[provider] = profile
      held.revision += 1
    },
  }
}

/** A route a refresh left a list on: `b` by id, `c` renamed, `x` described, sized for `x`. */
const REFRESHED: PiAiProviderProfile = {
  apiKeyEnv: 'R_KEY',
  models: [{ id: 'b' }, { id: 'c', name: 'My c' }, { id: 'x', name: 'Model x', contextWindow: 64_000 }],
  defaultMaxTokens: 32_000,
}

function setup(options: { providers?: Record<string, PiAiProviderProfile>; state?: Partial<RouteState> } = {}) {
  const store = memory(options.providers ?? { r: REFRESHED }, options.state)
  let now = 1_000_000
  let ids = 0
  const reset = createCatalogReset({
    installed,
    settings: store.settings,
    now: () => now,
    newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`,
  })
  return { reset, store, advance: (ms: number) => { now += ms } }
}

describe('preview', () => {
  it('says what going back to the built-in list changes', async () => {
    await expect(setup().reset.preview('r')).resolves.toEqual({
      id: '00000000-0000-4000-8000-000000000001',
      provider: 'r',
      listed: true,
      restored: [{ id: 'a', name: 'Installed a' }],
      dropped: [{ id: 'x', name: 'Model x' }],
      replaced: [{ id: 'c', name: 'My c' }],
      unchanged: [{ id: 'b', name: 'Installed b' }],
      defaultMaxTokens: 32_000,
      firstWrite: true,
    } satisfies ResetPreview)
  })

  it('finds nothing to reset on a route without a list of its own, whatever else it sets', async () => {
    const bare = { listed: false, restored: [], dropped: [], replaced: [], unchanged: [] }
    await expect(setup({ providers: {} }).reset.preview('r')).resolves.toMatchObject(bare)
    await expect(setup({ providers: { r: { modelOverrides: { b: { name: 'Renamed b' } }, defaultMaxTokens: 9_000 } } }).reset.preview('r')).resolves.toMatchObject(bare)
    const empty = await setup({ providers: { r: { models: [], defaultMaxTokens: 9_000 } } }).reset.preview('r')
    expect(empty).toMatchObject(bare)
    // The capability is only removed with a list.
    expect(empty).not.toHaveProperty('defaultMaxTokens')
  })

  it('says when the profile holds no providers yet, and when the route cannot be written', async () => {
    expect((await setup({ state: { firstWrite: false } }).reset.preview('r')).firstWrite).toBe(false)
    expect((await setup({ state: { blocked: 'expression' } }).reset.preview('r')).blocked).toBe('expression')
  })

  it('refuses a route the installed catalog has no chat model for', async () => {
    await expect(setup().reset.preview('custom')).rejects.toEqual(new Refusal('unsupported', 'custom'))
  })
})

describe('apply', () => {
  it('removes the list and the capability stated beside it, and nothing else', async () => {
    const { reset, store } = setup()
    const preview = await reset.preview('r')
    await expect(reset.apply(preview.id)).resolves.toEqual({ status: 'applied' })
    expect(store.held.writes).toEqual([{ provider: 'r', revision: 0, fields: { models: null, defaultMaxTokens: null } }])
    expect(store.held.providers['r']).toEqual({ apiKeyEnv: 'R_KEY' })
  })

  it('leaves a capability alone that no list stands beside', async () => {
    const { reset, store } = setup({ providers: { r: { models: [{ id: 'b' }] } } })
    await reset.apply((await reset.preview('r')).id)
    expect(store.held.writes[0]?.fields).toEqual({ models: null })
  })

  it('writes nothing on a route without a list of its own', async () => {
    const { reset, store } = setup({ providers: { r: { defaultMaxTokens: 9_000 } } })
    await expect(reset.apply((await reset.preview('r')).id)).resolves.toEqual({ status: 'unchanged' })
    expect(store.held.writes).toEqual([])
  })

  it('applies after another route changed, at the settings\' new revision', async () => {
    const { reset, store } = setup({ providers: { r: REFRESHED, other: {} } })
    const preview = await reset.preview('r')
    store.edit('other', { apiKeyEnv: 'OTHER_KEY' })
    await expect(reset.apply(preview.id)).resolves.toEqual({ status: 'applied' })
    expect(store.held.writes.map(write => write.revision)).toEqual([1])
  })

  it('asks for a new preview when the route changed since, or changes while writing', async () => {
    const changed = setup()
    const first = await changed.reset.preview('r')
    changed.store.edit('r', { ...REFRESHED, models: [{ id: 'b' }] })
    await expect(changed.reset.apply(first.id)).resolves.toEqual({ status: 'stale' })
    expect(changed.store.held.writes).toEqual([])
    // That preview is gone.
    await expect(changed.reset.apply(first.id)).resolves.toEqual({ status: 'expired' })

    const racing = setup()
    const second = await racing.reset.preview('r')
    racing.store.refuse(new WriteFailure('conflict'))
    await expect(racing.reset.apply(second.id)).resolves.toEqual({ status: 'stale' })
    await expect(racing.reset.apply(second.id)).resolves.toEqual({ status: 'expired' })
  })

  it('applies a preview once, and not after ten minutes', async () => {
    const { reset, advance, store } = setup()
    const once = await reset.preview('r')
    await reset.apply(once.id)
    await expect(reset.apply(once.id)).resolves.toEqual({ status: 'expired' })

    store.edit('r', REFRESHED)
    const late = await reset.preview('r')
    advance(10 * 60_000 + 1)
    await expect(reset.apply(late.id)).resolves.toEqual({ status: 'expired' })
    await expect(reset.apply('00000000-0000-4000-8000-00000000ffff')).resolves.toEqual({ status: 'expired' })
  })

  it('reports a route it cannot write, and keeps the preview for after it is fixed', async () => {
    const blocked = setup({ state: { blocked: 'expression' } })
    const preview = await blocked.reset.preview('r')
    await expect(blocked.reset.apply(preview.id)).resolves.toEqual({ status: 'blocked', reason: 'expression' })
    expect(blocked.store.held.writes).toEqual([])

    const overridden = setup()
    const next = await overridden.reset.preview('r')
    overridden.store.refuse(new WriteFailure('overridden'))
    await expect(overridden.reset.apply(next.id)).resolves.toEqual({ status: 'blocked', reason: 'overridden' })
    await expect(overridden.reset.apply(next.id)).resolves.toEqual({ status: 'applied' })
  })

  it('passes on why dsh refused the settings', async () => {
    const { reset, store } = setup()
    const preview = await reset.preview('r')
    store.refuse(new WriteFailure('rejected', 'llm-pi-ai: provider "r" is wrong'))
    await expect(reset.apply(preview.id)).resolves.toEqual({ status: 'rejected', detail: 'llm-pi-ai: provider "r" is wrong' })
  })
})
