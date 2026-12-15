/**
 * The npm catalog against the files the pinned pi-ai release ships: its manifest
 * schema is one the npm source reads, every route's file matches the manifest, and
 * reading it gives the chat models the installed catalog serves. The layout is
 * pi-ai's own, so a pi-ai upgrade that changes it fails here before it fails a
 * refresh.
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { builtinProviders, getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import { npmCatalog, SCHEMAS } from '../../src/host/models/npm.ts'

/** The pinned pi-ai's package directory. */
function packageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-ai/providers/all')))
  while (!existsSync(join(dir, 'package.json')) || (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: string }).name !== '@earendil-works/pi-ai') {
    const parent = dirname(dir)
    if (parent === dir) throw new Error('pi-ai package not found')
    dir = parent
  }
  return dir
}

const root = packageRoot()
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }
const DATA = `https://cdn.jsdelivr.net/npm/@earendil-works/pi-ai@${version}/dist/providers/data/`

/** The registry naming the pinned release, and jsDelivr serving its files from the installed package. */
const fetch = (async (input: string | URL | Request) => {
  const url = String(input)
  if (url === 'https://registry.npmjs.org/@earendil-works/pi-ai/latest') return Response.json({ version })
  if (!url.startsWith(DATA)) return new Response('not found', { status: 404 })
  const file = join(root, 'dist/providers/data', decodeURIComponent(url.slice(DATA.length)))
  return existsSync(file) ? new Response(readFileSync(file)) : new Response('not found', { status: 404 })
}) as typeof globalThis.fetch

describe('npm catalog layout of the pinned pi-ai', () => {
  it('has a manifest schema the npm source reads', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'dist/providers/data/.manifest.json'), 'utf8')) as { schemaVersion: number }
    expect(SCHEMAS.has(manifest.schemaVersion)).toBe(true)
  })

  it('reads every route the installed catalog serves as the chat models it serves', async () => {
    const catalog = npmCatalog(fetch)
    const routes = builtinProviders().map(provider => provider.id).filter(id => getBuiltinModels(id as Parameters<typeof getBuiltinModels>[0]).length > 0)
    expect(routes.length).toBeGreaterThan(10)
    for (const route of routes) {
      const { models, invalid, origin } = await catalog.models(route, new AbortController().signal)
      expect(origin, route).toMatchObject({ source: 'npm', version })
      const read = [...models.map(model => model.id), ...invalid.map(entry => entry.id)].sort()
      const served = getBuiltinModels(route as Parameters<typeof getBuiltinModels>[0]).map(model => model.id).sort()
      expect(read, route).toEqual(served)
    }
  })
})
