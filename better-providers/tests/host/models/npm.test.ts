import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { npmCatalog } from '../../../src/host/models/npm.ts'
import { CatalogFailure } from '../../../src/host/models/sync.ts'

const fixture = (name: string): string => readFileSync(new URL(`../../fixtures/npm/${name}`, import.meta.url), 'utf8')
const signal = new AbortController().signal

const REGISTRY = 'https://registry.npmjs.org/@earendil-works/pi-ai/latest'
const DATA = 'https://cdn.jsdelivr.net/npm/@earendil-works/pi-ai@1.10.0/dist/providers/data'

const sha256 = (body: string): string => createHash('sha256').update(body).digest('hex')
const json = (value: unknown, status = 200): Response => new Response(typeof value === 'string' ? value : JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

/** The registry and jsDelivr answering from `files` by URL; an Error fails the request, a missing URL answers 404. */
function serve(files: Record<string, Response | Error | string | object>) {
  const sent: { url: string; init?: RequestInit }[] = []
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    sent.push({ url, ...init === undefined ? {} : { init } })
    const answer = files[url]
    if (answer === undefined) return json({ error: 'not found' }, 404)
    if (answer instanceof Error) throw answer
    return answer instanceof Response ? answer : json(answer)
  }) as typeof globalThis.fetch
  return { catalog: npmCatalog(fetch), sent }
}

/** The 1.10.0 release, with `route` files of its own whose hashes the manifest lists. */
function release(routes: Record<string, string> = { 'openai-codex.json': fixture('openai-codex.json') }, manifest: Record<string, unknown> = {}) {
  const base = JSON.parse(fixture('manifest.json')) as Record<string, unknown>
  return {
    [REGISTRY]: fixture('latest.json'),
    [`${DATA}/.manifest.json`]: { ...base, files: Object.fromEntries(Object.entries(routes).map(([file, body]) => [file, sha256(body)])), ...manifest },
    ...Object.fromEntries(Object.entries(routes).map(([file, body]) => [`${DATA}/${file}`, body])),
  }
}

const failure = (catalog: ReturnType<typeof serve>['catalog'], route = 'openai-codex') => catalog.models(route, signal).then(() => undefined, (error: unknown) => error)

describe('npm catalog', () => {
  it('reads a route\'s chat models from the latest release, at that version', async () => {
    const { catalog, sent } = serve(release())
    const { models, invalid, origin } = await catalog.models('openai-codex', signal)
    expect(sent.map(request => request.url)).toEqual([REGISTRY, `${DATA}/.manifest.json`, `${DATA}/openai-codex.json`])
    expect(sent.every(request => request.init?.redirect === 'error')).toBe(true)
    expect(origin).toEqual({ source: 'npm', version: '1.10.0', generatedAt: Date.parse('2026-12-11T22:05:30.887Z') })
    expect(invalid).toEqual([])
    expect(models.map(model => model.id)).toEqual([
      'gpt-5.6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-6-astra', 'gpt-6-luna', 'gpt-6-sol',
      'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra',
    ])
    expect(models.at(-1)).toMatchObject({
      id: 'gpt-6.3-astra',
      name: 'GPT-6.3 Astra',
      api: 'openai-codex-responses',
      baseUrl: 'https://chatgpt.com/backend-api',
      input: ['text', 'image'],
      contextWindow: 272_000,
      maxTokens: 128_000,
      thinkingLevelMap: { off: null, minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    })
  })

  it('reads every protocol group, leaves out other kinds of model, and reports a malformed entry', async () => {
    const astra = (JSON.parse(fixture('openai-codex.json')) as Record<string, Record<string, Record<string, unknown>>>)['openai-codex-responses']!['chat:gpt-6.3-astra']!
    const route = JSON.stringify({
      'openai-responses': { 'chat:a': { ...astra, id: 'a', api: 'openai-responses' }, 'image:pic': { id: 'pic', type: 'image' } },
      'openai-decisions': { 'classifier:judge': { id: 'judge', type: 'classifier' } },
      'openai-completions': { 'chat:b': { ...astra, id: 'b', api: 'openai-completions' }, 'chat:broken': { id: 'broken', name: 'Broken' } },
    })
    const { models, invalid } = await serve(release({ 'openai.json': route })).catalog.models('openai', signal)
    expect(models.map(model => [model.id, model.api])).toEqual([['a', 'openai-responses'], ['b', 'openai-completions']])
    expect(invalid).toEqual([{ id: 'broken', name: 'Broken' }])
  })

  it('names a route the release has no file for as unknown', async () => {
    expect(await failure(serve(release()).catalog, 'xai')).toEqual(new CatalogFailure('unknown'))
  })

  it('refuses a layout it does not read: another manifest schema, no generation time, a version that is not one', async () => {
    expect(await failure(serve(release(undefined, { schemaVersion: 7 })).catalog)).toEqual(new CatalogFailure('invalid'))
    expect(await failure(serve(release(undefined, { generatedAt: 'soon' })).catalog)).toEqual(new CatalogFailure('invalid'))
    expect(await failure(serve({ ...release(), [REGISTRY]: { version: '../../evil' } }).catalog)).toEqual(new CatalogFailure('invalid'))
    expect(await failure(serve({ ...release(), [`${DATA}/.manifest.json`]: json('nope', 404) }).catalog)).toEqual(new CatalogFailure('invalid'))
    expect(await failure(serve({ ...release(), [`${DATA}/openai-codex.json`]: json('{}', 404) }).catalog)).toEqual(new CatalogFailure('invalid'))
    expect(await failure(serve({ ...release(), [`${DATA}/openai-codex.json`]: '[1, 2]' }).catalog)).toEqual(new CatalogFailure('invalid'))
  })

  it('refuses a route file whose content does not match the manifest', async () => {
    const files = release()
    expect(await failure(serve({ ...files, [`${DATA}/openai-codex.json`]: fixture('openai-codex.json').replace('GPT-6.3 Astra', 'GPT-6.3 Asrta') }).catalog)).toEqual(new CatalogFailure('invalid'))
  })

  it('names a registry or CDN it cannot reach as unreachable', async () => {
    expect(await failure(serve({ ...release(), [REGISTRY]: new TypeError('fetch failed') }).catalog)).toEqual(new CatalogFailure('unreachable'))
    expect(await failure(serve({ ...release(), [REGISTRY]: json({}, 503) }).catalog)).toEqual(new CatalogFailure('unreachable'))
    expect(await failure(serve({ ...release(), [`${DATA}/openai-codex.json`]: json({}, 502) }).catalog)).toEqual(new CatalogFailure('unreachable'))
  })
})
