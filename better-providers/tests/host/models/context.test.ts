import { describe, expect, it } from 'vitest'
import type { PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { Refusal } from '../../../src/host/kit/refusal.ts'
import type { CodexWindow } from '../../../src/host/models/codex-limits.ts'
import { createContextService, stampOf, type CompactionSettings, type LimitsRead, type ServedModel } from '../../../src/host/models/context.ts'
import { WriteFailure, type InstalledCatalog, type RouteFields, type RouteSettings } from '../../../src/host/models/sync.ts'
import type { ContextChange } from '../../../src/shared/models.wire.ts'

const ROUTE = 'openai-codex'
const signal = new AbortController().signal

/** dsh serves 6.3 Astra (refreshed in, not in the installed catalog), 6.2 Sol and 6 Astra. */
const SERVED: ServedModel[] = [
  { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', contextWindow: 272_000, reservedOutput: 0 },
  { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', contextWindow: 500_000, reservedOutput: 0 },
  { id: 'gpt-6-astra', name: 'GPT-6 Astra', contextWindow: 272_000, reservedOutput: 0 },
]

const installed: InstalledCatalog = {
  route: provider => provider !== ROUTE ? undefined : {
    api: 'openai-codex-responses',
    models: new Map([['gpt-6.2-sol', { name: 'GPT-6.2 Sol', contextWindow: 500_000 }], ['gpt-6-astra', { name: 'GPT-6 Astra', contextWindow: 272_000 }]]),
  },
}

const CODEX: Record<string, CodexWindow> = {
  'gpt-6.3-astra': { defaultWindow: 272_000, maxWindow: 872_000 },
  'gpt-6.2-sol': { defaultWindow: 500_000, maxWindow: 872_000 },
  'gpt-6-astra': { defaultWindow: 272_000, maxWindow: 272_000 },
}

function setup(options: { profile?: PiAiProviderProfile; limits?: LimitsRead; compaction?: Record<string, unknown> | null; blocked?: 'expression'; perPreset?: true } = {}) {
  const held = {
    profile: structuredClone(options.profile),
    revision: 3,
    writes: [] as RouteFields[],
    compaction: options.compaction === null ? undefined : structuredClone(options.compaction ?? {}),
    compactionWrites: 0,
  }
  let refuseCompaction: WriteFailure | undefined
  const settings: RouteSettings = {
    async read() {
      return { ...held.profile === undefined ? {} : { profile: structuredClone(held.profile) }, revision: held.revision, firstWrite: false, ...options.blocked === undefined ? {} : { blocked: options.blocked } }
    },
    async write(_provider, fields, revision) {
      if (revision !== held.revision) throw new WriteFailure('conflict')
      held.writes.push(structuredClone(fields))
      const profile: Record<string, unknown> = { ...held.profile }
      for (const [field, value] of Object.entries(fields)) {
        if (value === null) delete profile[field]
        else profile[field] = value
      }
      held.profile = profile as PiAiProviderProfile
      held.revision += 1
    },
  }
  const compaction: CompactionSettings = {
    read: () => held.compaction === undefined ? undefined : { raw: structuredClone(held.compaction), ...options.perPreset ? { perPreset: true as const } : {} },
    async write(expected, next) {
      if (refuseCompaction !== undefined) throw refuseCompaction
      if (stampOf(held.compaction) !== expected) throw new WriteFailure('conflict')
      held.compaction = next(structuredClone(held.compaction!))
      held.compactionWrites += 1
    },
  }
  const limits = options.limits ?? { status: 'read', limits: { clientVersion: '0.177.4', models: new Map(Object.entries(CODEX)) } }
  const service = createContextService({
    served: { list: async () => structuredClone(SERVED) },
    limits: { read: async () => limits },
    installed,
    settings,
    compaction,
  })
  return { service, held, refuseCompaction(error: WriteFailure) { refuseCompaction = error } }
}

const change = (fields: Omit<ContextChange, 'revision'>, revision = 3): ContextChange => ({ revision, ...fields })
const refusal = (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error instanceof Refusal ? error.reason : error)

describe('context view', () => {
  it('lists the served models with what Codex allows and the compaction settings of their own', async () => {
    const { service } = setup({
      profile: { models: [{ id: 'gpt-6.3-astra', contextWindow: 272_000 }, { id: 'gpt-6.2-sol' }, { id: 'gpt-6-astra' }] },
      compaction: { headroomTokens: 32_768, modelPolicies: [{ provider: ROUTE, model: 'gpt-6.2-sol', thresholdRatio: 0.9 }, { provider: 'other', model: 'gpt-6.2-sol', headroomTokens: 1 }] },
    })
    const view = await service.view(ROUTE, signal)
    expect(view).toMatchObject({
      provider: ROUTE,
      limits: { status: 'read', clientVersion: '0.177.4' },
      revision: 3,
      firstWrite: false,
      compaction: { thresholdRatio: 0.8, headroomTokens: 32_768, retain: { ratio: 0.16 } },
    })
    expect(view.compaction?.blocked).toBeUndefined()
    expect(view.models).toEqual([
      { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', contextWindow: 272_000, reservedOutput: 0, windowSet: true, codex: CODEX['gpt-6.3-astra'], compaction: {} },
      { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', contextWindow: 500_000, reservedOutput: 0, windowSet: false, codex: CODEX['gpt-6.2-sol'], compaction: { thresholdRatio: 0.9 } },
      { id: 'gpt-6-astra', name: 'GPT-6 Astra', contextWindow: 272_000, reservedOutput: 0, windowSet: false, codex: CODEX['gpt-6-astra'], locked: 'fixed', compaction: {} },
    ])
  })

  it('locks a model Codex does not list, and says why limits are missing', async () => {
    const listed = await setup({ limits: { status: 'read', limits: { clientVersion: '0.177.4', models: new Map([['gpt-6.2-sol', CODEX['gpt-6.2-sol']!]]) } } }).service.view(ROUTE, signal)
    expect(listed.models.find(model => model.id === 'gpt-6.3-astra')?.locked).toBe('not-listed')
    const signedOut = await setup({ limits: { status: 'signed-out' } }).service.view(ROUTE, signal)
    expect(signedOut.limits).toEqual({ status: 'signed-out' })
    expect(signedOut.models.every(model => model.codex === undefined && model.locked === undefined)).toBe(true)
  })

  it('has no compaction part without compaction-basic, and marks an expression in its configuration', async () => {
    expect((await setup({ compaction: null }).service.view(ROUTE, signal)).compaction).toBeUndefined()
    const expression = await setup({ compaction: { modelPolicies: { __jsExpr: 'policies()' } } }).service.view(ROUTE, signal)
    expect(expression.compaction?.blocked).toBe('expression')
  })

  it('shows compaction at its defaults, not to be written, where each agent preset runs its own', async () => {
    const { service } = setup({ compaction: {}, perPreset: true })
    const view = await service.view(ROUTE, signal)
    expect(view.compaction).toMatchObject({ thresholdRatio: 0.8, headroomTokens: 65_536, blocked: 'presets' })
  })

  it('serves only routes whose service sets limits', async () => {
    expect(await refusal(setup().service.view('xai', signal))).toBe('no-context-limits')
  })
})

describe('context change', () => {
  it('raises a window in the route\'s own list up to Codex\'s maximum', async () => {
    const { service, held } = setup({ profile: { models: [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', contextWindow: 272_000 }, { id: 'gpt-6.2-sol' }] } })
    expect(await service.change(ROUTE, change({ model: 'gpt-6.3-astra', contextWindow: 872_000 }), signal)).toEqual({ status: 'applied' })
    expect(held.profile?.models).toEqual([{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', contextWindow: 872_000 }, { id: 'gpt-6.2-sol' }])
    expect(await refusal(service.change(ROUTE, change({ model: 'gpt-6.3-astra', contextWindow: 900_000 }, 4), signal))).toBe('window-too-large')
  })

  it('writes an override when the route has no list, and removes it going back to a default the installed catalog has', async () => {
    const { service, held } = setup()
    expect(await service.change(ROUTE, change({ model: 'gpt-6.2-sol', contextWindow: 872_000 }), signal)).toEqual({ status: 'applied' })
    expect(held.profile).toEqual({ modelOverrides: { 'gpt-6.2-sol': { contextWindow: 872_000 } } })
    expect(await service.change(ROUTE, change({ model: 'gpt-6.2-sol', contextWindow: null }, 4), signal)).toEqual({ status: 'applied' })
    expect(held.writes.at(-1)).toEqual({ modelOverrides: null })
  })

  it('goes back to Codex\'s default by writing it for a model the installed catalog does not describe', async () => {
    const { service, held } = setup({ profile: { models: [{ id: 'gpt-6.3-astra', contextWindow: 872_000 }] } })
    await service.change(ROUTE, change({ model: 'gpt-6.3-astra', contextWindow: null }), signal)
    expect(held.profile?.models).toEqual([{ id: 'gpt-6.3-astra', contextWindow: 272_000 }])
    const offline = setup({ profile: { models: [{ id: 'gpt-6.3-astra', contextWindow: 872_000 }] }, limits: { status: 'signed-out' } })
    expect(await refusal(offline.service.change(ROUTE, change({ model: 'gpt-6.3-astra', contextWindow: null }), signal))).toBe('no-default')
  })

  it('refuses a window Codex does not allow, or one set without its limits', async () => {
    expect(await refusal(setup().service.change(ROUTE, change({ model: 'gpt-6-astra', contextWindow: 300_000 }), signal))).toBe('window-too-large')
    expect(await refusal(setup({ limits: { status: 'failed', reason: 'unreachable' } }).service.change(ROUTE, change({ model: 'gpt-6.2-sol', contextWindow: 600_000 }), signal))).toBe('limits-unknown')
    const unlisted = setup({ limits: { status: 'read', limits: { clientVersion: '0.177.4', models: new Map() } } })
    expect(await refusal(unlisted.service.change(ROUTE, change({ model: 'gpt-6.2-sol', contextWindow: 600_000 }), signal))).toBe('window-locked')
    expect(await refusal(setup().service.change(ROUTE, change({ model: 'gpt-9', contextWindow: 600_000 }), signal))).toBe('unknown-model')
  })

  it('sets compaction for one model only, and removes its entry when every field goes back to the global one', async () => {
    const others = { provider: 'kimi-coding', model: 'k3', thresholdRatio: 0.7 }
    const { service, held } = setup({ compaction: { auto: true, modelPolicies: [others] } })
    const view = await service.view(ROUTE, signal)
    expect(await service.change(ROUTE, change({ model: 'gpt-6.3-astra', headroomTokens: 32_768, thresholdRatio: 0.9, stamp: view.compaction!.stamp }), signal)).toEqual({ status: 'applied' })
    expect(held.compaction).toEqual({ auto: true, modelPolicies: [others, { provider: ROUTE, model: 'gpt-6.3-astra', thresholdRatio: 0.9, headroomTokens: 32_768 }] })
    expect(held.writes).toEqual([])
    const again = await service.view(ROUTE, signal)
    await service.change(ROUTE, change({ model: 'gpt-6.3-astra', headroomTokens: null, thresholdRatio: null, stamp: again.compaction!.stamp }), signal)
    expect(held.compaction).toEqual({ auto: true, modelPolicies: [others] })
  })

  it('checks compaction on the window the model gets, as compaction-basic would', async () => {
    const { service } = setup({ compaction: { headroomTokens: 65_536 } })
    const view = await service.view(ROUTE, signal)
    expect(await refusal(service.change(ROUTE, change({ model: 'gpt-6.3-astra', thresholdRatio: 0.1, stamp: view.compaction!.stamp }), signal))).toBe('compaction-ratio')
    expect(await refusal(service.change(ROUTE, change({ model: 'gpt-6.3-astra', headroomTokens: 300_000, stamp: view.compaction!.stamp }), signal))).toBe('compaction-no-room')
    expect(await service.change(ROUTE, change({ model: 'gpt-6.3-astra', contextWindow: 872_000, headroomTokens: 300_000, stamp: view.compaction!.stamp }), signal)).toEqual({ status: 'applied' })
  })

  it('answers stale when either setting changed since it was read, and unchanged when nothing would', async () => {
    const { service, held } = setup({ compaction: {} })
    const view = await service.view(ROUTE, signal)
    expect(await service.change(ROUTE, change({ model: 'gpt-6.2-sol', contextWindow: 600_000 }, 2), signal)).toEqual({ status: 'stale' })
    expect(await service.change(ROUTE, change({ model: 'gpt-6.2-sol', headroomTokens: 10_000, stamp: 'old' }), signal)).toEqual({ status: 'stale' })
    expect(await service.change(ROUTE, change({ model: 'gpt-6.2-sol', contextWindow: 500_000, headroomTokens: null, stamp: view.compaction!.stamp }), signal)).toEqual({ status: 'unchanged' })
    expect(held.writes).toEqual([])
    expect(held.compactionWrites).toBe(0)
  })

  it('says what was written when compaction is refused after the window', async () => {
    const setupped = setup({ compaction: {} })
    const view = await setupped.service.view(ROUTE, signal)
    setupped.refuseCompaction(new WriteFailure('rejected', 'compaction-basic did not start'))
    expect(await setupped.service.change(ROUTE, change({ model: 'gpt-6.2-sol', contextWindow: 600_000, headroomTokens: 10_000, stamp: view.compaction!.stamp }), signal))
      .toEqual({ status: 'partial', detail: 'compaction-basic did not start' })
    expect(setupped.held.profile).toEqual({ modelOverrides: { 'gpt-6.2-sol': { contextWindow: 600_000 } } })
  })

  it('writes the window but not compaction where each agent preset runs its own', async () => {
    const { service, held } = setup({ compaction: {}, perPreset: true })
    const view = await service.view(ROUTE, signal)
    expect(await service.change(ROUTE, change({ model: 'gpt-6.2-sol', headroomTokens: 10_000, stamp: view.compaction!.stamp }), signal)).toEqual({ status: 'blocked', reason: 'compaction-presets' })
    expect(await service.change(ROUTE, change({ model: 'gpt-6.2-sol', contextWindow: 872_000 }), signal)).toEqual({ status: 'applied' })
    expect(held.compactionWrites).toBe(0)
  })

  it('does not write compaction into an expression, nor a route that cannot be written', async () => {
    const expression = setup({ compaction: { modelPolicies: { __jsExpr: 'policies()' } } })
    const view = await expression.service.view(ROUTE, signal)
    expect(await expression.service.change(ROUTE, change({ model: 'gpt-6.2-sol', headroomTokens: 10_000, stamp: view.compaction!.stamp }), signal)).toEqual({ status: 'blocked', reason: 'compaction-expression' })
    expect(await setup({ blocked: 'expression' }).service.change(ROUTE, change({ model: 'gpt-6.2-sol', contextWindow: 600_000 }), signal)).toEqual({ status: 'blocked', reason: 'expression' })
    expect(await refusal(setup({ compaction: null }).service.change(ROUTE, change({ model: 'gpt-6.2-sol', headroomTokens: 10_000 }), signal))).toBe('no-compaction')
  })
})
