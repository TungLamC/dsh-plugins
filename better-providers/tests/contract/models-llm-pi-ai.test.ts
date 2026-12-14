/**
 * The model refresh and reset against the real llm-pi-ai: every profile they write
 * passes the check llm-pi-ai runs before dsh writes its settings, and the
 * compatibility switches a refresh carries over are exactly the ones llm-pi-ai lets
 * a profile set.
 * The installed catalog is the real pi-ai the workspace pins; the newest is the
 * pi.dev fixtures. The fixtures are a snapshot the pinned pi-ai may have caught up
 * with, so a scenario that needs the newest catalog to add models runs against the
 * installed catalog as an older pi-ai shipped it (`olderCatalog`).
 */

import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as llmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import type { PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { builtinProviders, getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import { createContextService } from '../../src/host/models/context.ts'
import { OFFERED_COMPAT } from '../../src/host/models/entry.ts'
import { installedCatalog } from '../../src/host/models/local.ts'
import { piDevCatalog } from '../../src/host/models/pi-dev.ts'
import { createCatalogReset } from '../../src/host/models/reset.ts'
import { createCatalogSync, WriteFailure, type InstalledCatalog, type RouteSettings } from '../../src/host/models/sync.ts'

const cleanup: (() => unknown)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })

type Providers = Record<string, PiAiProviderProfile>

/** llm-pi-ai's check of a new configuration, as the configuration editor runs it before writing. */
async function piAiCheck(): Promise<(providers: Providers) => void> {
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  ctx.reflect.provide('llm', {
    registerConfigurableProviders: () => ({ replace() {}, dispose() {} }),
    registerModelDiscovery: () => () => {},
    registerAdapter: () => ({ replace() {}, dispose() {} }),
  })
  const fiber = await ctx.plugin(llmPiAi, { providers: {} })
  return (providers) => {
    fiber.resolveConfig({ providers: structuredClone(providers) })
  }
}

/** Route settings held in memory, written only when llm-pi-ai accepts them. */
function checkedSettings(check: (providers: Providers) => void, providers: Providers = {}): RouteSettings & { providers: Providers } {
  const held = { providers: structuredClone(providers), revision: 0 }
  return {
    get providers() { return held.providers },
    async read(provider) {
      return { ...Object.hasOwn(held.providers, provider) ? { profile: structuredClone(held.providers[provider]!) } : {}, revision: held.revision, firstWrite: true }
    },
    async write(provider, fields) {
      const profile: Record<string, unknown> = { ...held.providers[provider] }
      for (const [field, value] of Object.entries(fields)) {
        if (value === null) delete profile[field]
        else profile[field] = value
      }
      const next = { ...held.providers, [provider]: profile as PiAiProviderProfile }
      try {
        check(next)
      } catch (error) {
        throw new WriteFailure('rejected', error instanceof Error ? error.message : String(error))
      }
      held.providers = next
      held.revision += 1
    },
  }
}

const fixture = (route: string): string => readFileSync(new URL(`../fixtures/pi-dev/${route}.json`, import.meta.url), 'utf8')

const piDev = piDevCatalog((async (input: string | URL | Request) => {
  return new Response(fixture(String(input).split('/').at(-1)!), { headers: { 'content-type': 'application/json' } })
}) as typeof fetch)

/**
 * The installed catalog as a pi-ai older than the fixtures shipped one route: without
 * `missing`, the models the scenario has the newest catalog add, and without any model
 * the fixture does not have, which the newest catalog would otherwise withdraw.
 */
function olderCatalog(route: string, missing: readonly string[]): InstalledCatalog {
  const real = installedCatalog()
  const snapshot = new Set(Object.keys(JSON.parse(fixture(route)) as object))
  return {
    route(provider) {
      const found = real.route(provider)
      if (found === undefined || provider !== route) return found
      return { ...found, models: new Map([...found.models].filter(([id]) => snapshot.has(id) && !missing.includes(id))) }
    },
  }
}

const CODEX_NEW = ['gpt-6.1-terra']
const KIMI_NEW = ['k3.1-pro', 'k3.1-pro-highspeed']

const signal = new AbortController().signal

describe('model refresh with llm-pi-ai', () => {
  it('carries over exactly the compatibility switches llm-pi-ai lets a profile set, for every protocol of the catalog', async () => {
    const check = await piAiCheck()
    const fields = Object.entries((llmPiAi.Config as unknown as { dict: { providers: { inner: { dict: { compat: { dict: Record<string, { type: string; list?: { value?: unknown }[] }> } } } } } })
      .dict.providers.inner.dict.compat.dict)
    const sample = (node: { type: string; list?: { value?: unknown }[] }): unknown =>
      node.type === 'boolean' ? true : node.type === 'number' ? 1 : node.type === 'dict' ? { probe: true } : node.list?.[0]?.value
    // One catalog model of every protocol, on its own route.
    const byApi = new Map<string, { route: string; model: string }>()
    for (const provider of builtinProviders()) {
      for (const model of getBuiltinModels(provider.id as Parameters<typeof getBuiltinModels>[0])) {
        if (!byApi.has(model.api)) byApi.set(model.api, { route: provider.id, model: model.id })
      }
    }
    expect(byApi.size).toBeGreaterThan(3)
    for (const [api, { route, model }] of byApi) {
      const offered = fields.filter(([field, node]) => {
        try {
          check({ [route]: { models: [{ id: model, compat: { [field]: sample(node) } }] } } as Providers)
          return true
        } catch {
          return false
        }
      }).map(([field]) => field)
      expect([api, [...OFFERED_COMPAT[api] ?? []].sort()]).toEqual([api, offered.sort()])
    }
  })

  it('adds a model only the newest catalog has to a route llm-pi-ai then serves', async () => {
    const settings = checkedSettings(await piAiCheck(), { 'openai-codex': {} })
    const sync = createCatalogSync({ remote: piDev, installed: olderCatalog('openai-codex', CODEX_NEW), settings })
    const preview = await sync.preview('openai-codex', signal)
    expect(preview.added).toEqual([{ id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', inherited: false }])
    expect(preview.removed).toEqual([])
    await expect(sync.apply(preview.id, { add: ['gpt-6.1-terra'], keep: [] })).resolves.toEqual({ status: 'applied' })
    const models = settings.providers['openai-codex']?.models ?? []
    expect(models.slice(0, -1).every(entry => Object.keys(entry).length === 1)).toBe(true)
    expect(models.at(-1)).toEqual({
      id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', contextWindow: 500_000, input: ['text', 'image'],
      reasoningEfforts: { off: 'none', minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    })
    expect(settings.providers['openai-codex']).not.toHaveProperty('api')
    expect(settings.providers['openai-codex']?.defaultMaxTokens).toBe(128_000)
  })

  it('adds models with their offered switches and leaves out those llm-pi-ai withholds', async () => {
    const settings = checkedSettings(await piAiCheck())
    const sync = createCatalogSync({ remote: piDev, installed: olderCatalog('kimi-coding', KIMI_NEW), settings })
    const preview = await sync.preview('kimi-coding', signal)
    expect(preview.added.map(model => model.id)).toEqual(['k3.1-pro', 'k3.1-pro-highspeed'])
    await expect(sync.apply(preview.id, { add: ['k3.1-pro', 'k3.1-pro-highspeed'], keep: [] })).resolves.toEqual({ status: 'applied' })
    const added = settings.providers['kimi-coding']?.models?.find(entry => entry.id === 'k3.1-pro')
    expect(added?.compat).toMatchObject({ thinkingFormat: 'openai', maxTokensField: 'max_tokens' })
    expect(added?.compat).not.toHaveProperty('supportsMidConvoSystemMessages')
  })

  it('folds a route\'s overrides into the list it writes', async () => {
    const settings = checkedSettings(await piAiCheck(), { 'kimi-coding': { modelOverrides: { k3: { name: 'My K3' } } } })
    const sync = createCatalogSync({ remote: piDev, installed: olderCatalog('kimi-coding', KIMI_NEW), settings })
    const preview = await sync.preview('kimi-coding', signal)
    await expect(sync.apply(preview.id, { add: ['k3.1-pro'], keep: [] })).resolves.toEqual({ status: 'applied' })
    expect(settings.providers['kimi-coding']).not.toHaveProperty('modelOverrides')
    expect(settings.providers['kimi-coding']?.models?.[0]).toEqual({ id: 'k3', name: 'My K3' })
  })

  it('finds nothing to change on a route the newest catalog matches', async () => {
    const sync = createCatalogSync({ remote: piDev, installed: installedCatalog(), settings: checkedSettings(await piAiCheck()) })
    const preview = await sync.preview('xai', signal)
    expect([preview.added, preview.removed, preview.skipped]).toEqual([[], [], []])
    await expect(sync.apply(preview.id, { add: [], keep: [] })).resolves.toEqual({ status: 'unchanged' })
  })

  it('resets a refreshed route to the built-in list once dsh installs a pi-ai that caught up', async () => {
    const settings = checkedSettings(await piAiCheck(), { 'openai-codex': {} })
    // Under an older pi-ai, a refresh lists the route and describes the model that pi-ai did not ship.
    const refresh = createCatalogSync({ remote: piDev, installed: olderCatalog('openai-codex', CODEX_NEW), settings })
    await refresh.apply((await refresh.preview('openai-codex', signal)).id, { add: CODEX_NEW, keep: [] })
    const listed = settings.providers['openai-codex']!.models!.map(entry => entry.id)
    expect(listed).toEqual(expect.arrayContaining(CODEX_NEW))

    // dsh then installs the pinned pi-ai.
    const installed = installedCatalog()
    const builtIn = [...installed.route('openai-codex')!.models.keys()]
    const reset = createCatalogReset({ installed, settings })
    const preview = await reset.preview('openai-codex')
    expect(preview.listed).toBe(true)
    expect(preview.defaultMaxTokens).toBe(128_000)
    // The described model is the catalog's own by now, or gone from it; either way its description goes.
    expect([...preview.replaced, ...preview.dropped].map(model => model.id)).toEqual(CODEX_NEW)
    expect(preview.unchanged.map(model => model.id)).toEqual(listed.filter(id => !CODEX_NEW.includes(id)))
    expect(preview.restored.map(model => model.id)).toEqual(builtIn.filter(id => !listed.includes(id)))

    // The settings write only what llm-pi-ai accepts: the route is left with nothing of the refresh.
    await expect(reset.apply(preview.id)).resolves.toEqual({ status: 'applied' })
    expect(settings.providers['openai-codex']).toEqual({})
    await expect(reset.preview('openai-codex')).resolves.toMatchObject({ listed: false })
  })

  it('passes on llm-pi-ai\'s refusal', async () => {
    const settings = checkedSettings(await piAiCheck(), { 'kimi-coding': { modelOverrides: { k3: { name: 'My K3' } } } })
    // An override another layer keeps cannot be removed: the list then stands beside it.
    const kept = settings.write.bind(settings)
    settings.write = async (provider, { modelOverrides: _kept, ...fields }, revision) => kept(provider, fields, revision)
    const sync = createCatalogSync({ remote: piDev, installed: olderCatalog('kimi-coding', KIMI_NEW), settings })
    const preview = await sync.preview('kimi-coding', signal)
    const outcome = await sync.apply(preview.id, { add: ['k3.1-pro'], keep: [] })
    expect(outcome).toMatchObject({ status: 'rejected', detail: expect.stringContaining('modelOverrides') })
  })
})

describe('context windows with llm-pi-ai', () => {
  it('writes a window llm-pi-ai accepts, as an override and in the route\'s own list, and removes it again', async () => {
    const check = await piAiCheck()
    const installed = installedCatalog()
    const codex = [...installed.route('openai-codex')!.models].map(([id, model]) => ({ id, name: model.name, contextWindow: model.contextWindow!, reservedOutput: 0 }))
    const limits = new Map(codex.map(model => [model.id, { defaultWindow: model.contextWindow, maxWindow: 872_000 }]))
    const context = (settings: RouteSettings) => createContextService({
      served: { list: async () => codex },
      limits: { read: async () => ({ status: 'read', limits: { clientVersion: '0.177.4', models: limits } }) },
      installed,
      settings,
      compaction: { read: () => undefined, write: async () => {} },
    })
    const model = codex[0]!.id

    const overridden = checkedSettings(check)
    await expect(context(overridden).change('openai-codex', { model, contextWindow: 872_000, revision: 0 }, signal)).resolves.toEqual({ status: 'applied' })
    expect(overridden.providers['openai-codex']).toEqual({ modelOverrides: { [model]: { contextWindow: 872_000 } } })
    await expect(context(overridden).change('openai-codex', { model, contextWindow: null, revision: 1 }, signal)).resolves.toEqual({ status: 'applied' })
    expect(overridden.providers['openai-codex']).toEqual({})

    const listed = checkedSettings(check, { 'openai-codex': { models: codex.map(entry => ({ id: entry.id })) } })
    await expect(context(listed).change('openai-codex', { model, contextWindow: 600_000, revision: 0 }, signal)).resolves.toEqual({ status: 'applied' })
    expect(listed.providers['openai-codex']!.models![0]).toEqual({ id: model, contextWindow: 600_000 })
  })
})
