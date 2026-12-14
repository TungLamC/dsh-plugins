/**
 * The newest of several pi-ai catalogs. Every source is a whole catalog of a route
 * as pi-ai's generator made it at some moment, so the one generated last is taken
 * as it is: merging them would bring back models the later one dropped. The sources
 * are read at once; one that fails leaves the others, and only when every one
 * fails does the refresh fail.
 */

import type { CatalogOrigin, CatalogSource } from '../../shared/models.wire.ts'
import { CatalogFailure, type RemoteCatalog } from './sync.ts'

/** Whether `next` was generated after `best`; a catalog that does not say when leaves the earlier choice. */
function later(next: CatalogOrigin, best: CatalogOrigin): boolean {
  return next.generatedAt !== undefined && best.generatedAt !== undefined && next.generatedAt > best.generatedAt
}

/** What every source failing makes of the refresh: worth retrying if any was unreachable, unknown only if every one was. */
function failureOf(errors: readonly unknown[]): CatalogFailure {
  const codes = errors.map(error => error instanceof CatalogFailure ? error.code : 'unreachable')
  return new CatalogFailure(codes.includes('unreachable') ? 'unreachable' : codes.includes('invalid') ? 'invalid' : 'unknown')
}

/**
 * @param sources - in order of preference when two catalogs are equally new.
 * @param report - told of a source that failed while another was read.
 */
export function newestCatalog(
  sources: readonly (readonly [CatalogSource, RemoteCatalog])[],
  report?: (source: CatalogSource, provider: string, error: unknown) => void,
): RemoteCatalog {
  return {
    async models(provider, signal) {
      const settled = await Promise.allSettled(sources.map(([, catalog]) => catalog.models(provider, signal)))
      signal.throwIfAborted()
      const read = settled.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
      const errors = settled.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : [])
      if (read.length === 0) throw failureOf(errors)
      const unavailable = sources.filter((_, index) => settled[index]!.status === 'rejected').map(([source]) => source)
      settled.forEach((result, index) => {
        if (result.status === 'rejected') report?.(sources[index]![0], provider, result.reason)
      })
      const newest = read.reduce((best, next) => later(next.origin, best.origin) ? next : best)
      return unavailable.length === 0 ? newest : { ...newest, origin: { ...newest.origin, unavailable } }
    },
  }
}
