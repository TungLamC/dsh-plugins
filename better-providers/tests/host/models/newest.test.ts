import { describe, expect, it } from 'vitest'
import type { CatalogOrigin, CatalogSource } from '../../../src/shared/models.wire.ts'
import { newestCatalog } from '../../../src/host/models/newest.ts'
import { CatalogFailure, type CatalogModel, type RemoteCatalog } from '../../../src/host/models/sync.ts'

const signal = new AbortController().signal

function model(id: string): CatalogModel {
  return { id, name: id, api: 'openai-completions', baseUrl: 'https://api.example.test/v1', reasoning: false, input: ['text'], contextWindow: 64_000, maxTokens: 8_000 }
}

/** A source answering one model named after it, generated at `generatedAt`; an Error fails it. */
function source(name: string, answer: Omit<CatalogOrigin, 'source'> | Error, origin: CatalogSource = 'pi.dev'): RemoteCatalog & { calls: number } {
  const catalog = {
    calls: 0,
    async models() {
      catalog.calls += 1
      if (answer instanceof Error) throw answer
      return { models: [model(name)], invalid: [], origin: { source: origin, ...answer } }
    },
  }
  return catalog
}

const read = (catalog: RemoteCatalog) => catalog.models('r', signal).then(result => ({ ids: result.models.map(entry => entry.id), origin: result.origin }))

describe('newest catalog', () => {
  it('takes the catalog generated last, whole', async () => {
    const npmNewer = newestCatalog([['pi.dev', source('dev', { generatedAt: 1 })], ['npm', source('npm', { version: '1.10.0', generatedAt: 2 }, 'npm')]])
    expect(await read(npmNewer)).toEqual({ ids: ['npm'], origin: { source: 'npm', version: '1.10.0', generatedAt: 2 } })
    const devNewer = newestCatalog([['pi.dev', source('dev', { generatedAt: 3 })], ['npm', source('npm', { version: '1.10.0', generatedAt: 2 }, 'npm')]])
    expect(await read(devNewer)).toEqual({ ids: ['dev'], origin: { source: 'pi.dev', generatedAt: 3 } })
  })

  it('keeps the first source when the catalogs are equally new, or one does not say when it was made', async () => {
    const tie = newestCatalog([['pi.dev', source('dev', { generatedAt: 2 })], ['npm', source('npm', { generatedAt: 2 }, 'npm')]])
    expect((await read(tie)).ids).toEqual(['dev'])
    const undated = newestCatalog([['pi.dev', source('dev', {})], ['npm', source('npm', { generatedAt: 2 }, 'npm')]])
    expect((await read(undated)).ids).toEqual(['dev'])
  })

  it('uses the sources that could be read, says which could not, and reports them', async () => {
    const reported: [CatalogSource, string, unknown][] = []
    const failed = new CatalogFailure('unreachable')
    const catalog = newestCatalog(
      [['pi.dev', source('dev', failed)], ['npm', source('npm', { version: '1.10.0', generatedAt: 2 }, 'npm')]],
      (name, provider, error) => { reported.push([name, provider, error]) },
    )
    expect(await read(catalog)).toEqual({ ids: ['npm'], origin: { source: 'npm', version: '1.10.0', generatedAt: 2, unavailable: ['pi.dev'] } })
    expect(reported).toEqual([['pi.dev', 'r', failed]])
  })

  it('fails only when every source fails: worth retrying if one was unreachable, unknown only if every one was', async () => {
    const both = (a: Error, b: Error) => newestCatalog([['pi.dev', source('dev', a)], ['npm', source('npm', b, 'npm')]]).models('r', signal).then(() => undefined, (error: unknown) => error)
    expect(await both(new CatalogFailure('unknown'), new CatalogFailure('unknown'))).toEqual(new CatalogFailure('unknown'))
    expect(await both(new CatalogFailure('unknown'), new CatalogFailure('invalid'))).toEqual(new CatalogFailure('invalid'))
    expect(await both(new CatalogFailure('invalid'), new CatalogFailure('unreachable'))).toEqual(new CatalogFailure('unreachable'))
    expect(await both(new CatalogFailure('unknown'), new Error('boom'))).toEqual(new CatalogFailure('unreachable'))
  })

  it('reads every source at once', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const slow: RemoteCatalog = { async models() { await gate; return { models: [], invalid: [], origin: { source: 'pi.dev', generatedAt: 1 } } } }
    const fast = source('npm', { generatedAt: 2 }, 'npm')
    const pending = newestCatalog([['pi.dev', slow], ['npm', fast]]).models('r', signal)
    await Promise.resolve()
    expect(fast.calls).toBe(1)
    release()
    expect((await pending).origin.source).toBe('npm')
  })

  it('gives up when the refresh is aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const catalog = newestCatalog([['pi.dev', source('dev', { generatedAt: 1 })]])
    await expect(catalog.models('r', controller.signal)).rejects.toThrow()
  })
})
