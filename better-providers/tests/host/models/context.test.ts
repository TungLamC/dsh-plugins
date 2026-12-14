import { describe, expect, it } from 'vitest'
import type { PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { Refusal } from '../../../src/host/kit/refusal.ts'
import type { CodexWindow } from '../../../src/host/models/codex-limits.ts'
import { createContextService, type LimitsRead, type ServedModel } from '../../../src/host/models/context.ts'
import { WriteFailure, type InstalledCatalog, type RouteFields, type RouteSettings } from '../../../src/host/models/sync.ts'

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

function setup(options: { profile?: PiAiProviderProfile; limits?: LimitsRead; blocked?: 'expression' } = {}) {
  const held = { profile: structuredClone(options.profile), revision: 3, writes: [] as RouteFields[] }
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
  const limits = options.limits ?? { status: 'read', limits: { clientVersion: '0.177.4', models: new Map(Object.entries(CODEX)) } }
  const service = createContextService({
    served: { list: async () => structuredClone(SERVED) },
    limits: { read: async () => limits },
    installed,
    settings,
  })
  return { service, held }
}

const refusal = (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error instanceof Refusal ? error.reason : error)

describe('context view', () => {
  it('lists the served models with what Codex allows', async () => {
    const { service } = setup({ profile: { models: [{ id: 'gpt-6.3-astra', contextWindow: 272_000 }, { id: 'gpt-6.2-sol' }, { id: 'gpt-6-astra' }] } })
    const view = await service.view(ROUTE, signal)
    expect(view).toEqual({
      provider: ROUTE,
      limits: { status: 'read', clientVersion: '0.177.4' },
      revision: 3,
      firstWrite: false,
      models: [
        { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', contextWindow: 272_000, reservedOutput: 0, windowSet: true, codex: CODEX['gpt-6.3-astra'] },
        { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', contextWindow: 500_000, reservedOutput: 0, windowSet: false, codex: CODEX['gpt-6.2-sol'] },
        { id: 'gpt-6-astra', name: 'GPT-6 Astra', contextWindow: 272_000, reservedOutput: 0, windowSet: false, codex: CODEX['gpt-6-astra'], locked: 'fixed' },
      ],
    })
  })

  it('locks a model Codex does not list, and says why limits are missing', async () => {
    const listed = await setup({ limits: { status: 'read', limits: { clientVersion: '0.177.4', models: new Map([['gpt-6.2-sol', CODEX['gpt-6.2-sol']!]]) } } }).service.view(ROUTE, signal)
    expect(listed.models.find(model => model.id === 'gpt-6.3-astra')?.locked).toBe('not-listed')
    const signedOut = await setup({ limits: { status: 'signed-out' } }).service.view(ROUTE, signal)
    expect(signedOut.limits).toEqual({ status: 'signed-out' })
    expect(signedOut.models.every(model => model.codex === undefined && model.locked === undefined)).toBe(true)
  })

  it('serves only routes whose service sets limits', async () => {
    expect(await refusal(setup().service.view('xai', signal))).toBe('no-context-limits')
  })
})

describe('context change', () => {
  it('raises a window in the route\'s own list up to Codex\'s maximum', async () => {
    const { service, held } = setup({ profile: { models: [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', contextWindow: 272_000 }, { id: 'gpt-6.2-sol' }] } })
    expect(await service.change(ROUTE, { model: 'gpt-6.3-astra', contextWindow: 872_000, revision: 3 }, signal)).toEqual({ status: 'applied' })
    expect(held.profile?.models).toEqual([{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', contextWindow: 872_000 }, { id: 'gpt-6.2-sol' }])
    expect(await refusal(service.change(ROUTE, { model: 'gpt-6.3-astra', contextWindow: 900_000, revision: 4 }, signal))).toBe('window-too-large')
  })

  it('writes an override when the route has no list, and removes it going back to a default the installed catalog has', async () => {
    const { service, held } = setup()
    expect(await service.change(ROUTE, { model: 'gpt-6.2-sol', contextWindow: 872_000, revision: 3 }, signal)).toEqual({ status: 'applied' })
    expect(held.profile).toEqual({ modelOverrides: { 'gpt-6.2-sol': { contextWindow: 872_000 } } })
    expect(await service.change(ROUTE, { model: 'gpt-6.2-sol', contextWindow: null, revision: 4 }, signal)).toEqual({ status: 'applied' })
    expect(held.writes.at(-1)).toEqual({ modelOverrides: null })
  })

  it('goes back to Codex\'s default by writing it for a model the installed catalog does not describe', async () => {
    const { service, held } = setup({ profile: { models: [{ id: 'gpt-6.3-astra', contextWindow: 872_000 }] } })
    await service.change(ROUTE, { model: 'gpt-6.3-astra', contextWindow: null, revision: 3 }, signal)
    expect(held.profile?.models).toEqual([{ id: 'gpt-6.3-astra', contextWindow: 272_000 }])
    const offline = setup({ profile: { models: [{ id: 'gpt-6.3-astra', contextWindow: 872_000 }] }, limits: { status: 'signed-out' } })
    expect(await refusal(offline.service.change(ROUTE, { model: 'gpt-6.3-astra', contextWindow: null, revision: 3 }, signal))).toBe('no-default')
  })

  it('refuses a window Codex does not allow, one too small to compact, or one set without its limits', async () => {
    expect(await refusal(setup().service.change(ROUTE, { model: 'gpt-6-astra', contextWindow: 300_000, revision: 3 }, signal))).toBe('window-too-large')
    expect(await refusal(setup().service.change(ROUTE, { model: 'gpt-6.2-sol', contextWindow: 60_000, revision: 3 }, signal))).toBe('window-too-small')
    expect(await refusal(setup({ limits: { status: 'failed', reason: 'unreachable' } }).service.change(ROUTE, { model: 'gpt-6.2-sol', contextWindow: 600_000, revision: 3 }, signal))).toBe('limits-unknown')
    const unlisted = setup({ limits: { status: 'read', limits: { clientVersion: '0.177.4', models: new Map() } } })
    expect(await refusal(unlisted.service.change(ROUTE, { model: 'gpt-6.2-sol', contextWindow: 600_000, revision: 3 }, signal))).toBe('window-locked')
    expect(await refusal(setup().service.change(ROUTE, { model: 'gpt-9', contextWindow: 600_000, revision: 3 }, signal))).toBe('unknown-model')
  })

  it('answers stale when the settings changed since they were read, and unchanged when nothing would', async () => {
    const { service, held } = setup()
    expect(await service.change(ROUTE, { model: 'gpt-6.2-sol', contextWindow: 600_000, revision: 2 }, signal)).toEqual({ status: 'stale' })
    expect(await service.change(ROUTE, { model: 'gpt-6.2-sol', contextWindow: 500_000, revision: 3 }, signal)).toEqual({ status: 'unchanged' })
    expect(held.writes).toEqual([])
  })

  it('does not write a route that cannot be written', async () => {
    expect(await setup({ blocked: 'expression' }).service.change(ROUTE, { model: 'gpt-6.2-sol', contextWindow: 600_000, revision: 3 }, signal)).toEqual({ status: 'blocked', reason: 'expression' })
  })
})
