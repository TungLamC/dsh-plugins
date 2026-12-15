/**
 * The newest pi-ai catalog as pi.dev publishes it: `GET /api/models/providers/<id>`
 * answers the route's models keyed by id, each a pi-ai `Model`, and its
 * `Last-Modified` says when that catalog was published. pi.dev publishes a catalog
 * generated from pi's main branch on weekday business hours in Vienna, or when a
 * maintainer publishes one by hand.
 */
import { CATALOG_SOURCES } from "../../shared/models.wire.js";
import { isRecord, readEntries } from "./entries.js";
import { CatalogFailure } from "./sync.js";
const TIMEOUT_MS = 30_000;
export function piDevCatalog(fetch) {
    return {
        async models(provider, signal) {
            let response;
            try {
                response = await fetch(CATALOG_SOURCES['pi.dev'].url(provider), {
                    redirect: 'error',
                    headers: { accept: 'application/json' },
                    signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
                });
            }
            catch {
                throw new CatalogFailure('unreachable');
            }
            if (!response.ok) {
                await response.body?.cancel().catch(() => undefined);
                throw new CatalogFailure(response.status === 404 ? 'unknown' : 'unreachable');
            }
            let body;
            try {
                body = await response.json();
            }
            catch {
                throw new CatalogFailure('invalid');
            }
            if (!isRecord(body))
                throw new CatalogFailure('invalid');
            const published = Date.parse(response.headers.get('last-modified') ?? '');
            return {
                ...readEntries(Object.entries(body)),
                origin: { source: 'pi.dev', ...Number.isNaN(published) ? {} : { generatedAt: published } },
            };
        },
    };
}
