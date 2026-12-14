/**
 * The pi-ai catalog the latest npm release of `@earendil-works/pi-ai` ships. The
 * registry names the release; its files are read from jsDelivr, at that version:
 *
 * - `dist/providers/data/.manifest.json`: the layout's `schemaVersion`, when the
 *   catalog was generated, and the SHA-256 of every route's file;
 * - `dist/providers/data/<route>.json`: the route's models grouped by protocol,
 *   keyed `<type>:<id>`, each a pi-ai `Model` as pi.dev serves it.
 *
 * The layout is pi-ai's own, not part of its exports: a manifest with a schema this
 * file does not read is refused as invalid, and the contract test checks the pi-ai
 * the workspace pins. A route's models come in protocol groups, so on a route with
 * several protocols their order differs from pi.dev's.
 */
import { createHash } from 'node:crypto';
import { isRecord, readEntries } from "./entries.js";
import { CatalogFailure } from "./sync.js";
const PACKAGE = '@earendil-works/pi-ai';
const REGISTRY = `https://registry.npmjs.org/${PACKAGE}/latest`;
const FILES = (version) => `https://cdn.jsdelivr.net/npm/${PACKAGE}@${version}/dist/providers/data`;
/** The manifest schemas whose layout this file reads. */
export const SCHEMAS = new Set([6]);
const TIMEOUT_MS = 30_000;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const HASH = /^[0-9a-f]{64}$/;
const CHAT = 'chat:';
function manifestOf(body) {
    if (!isRecord(body) || typeof body['schemaVersion'] !== 'number' || !SCHEMAS.has(body['schemaVersion']) || !isRecord(body['files'])) {
        throw new CatalogFailure('invalid');
    }
    const generatedAt = typeof body['generatedAt'] === 'string' ? Date.parse(body['generatedAt']) : Number.NaN;
    if (Number.isNaN(generatedAt))
        throw new CatalogFailure('invalid');
    const files = new Map();
    for (const [file, hash] of Object.entries(body['files']))
        if (typeof hash === 'string' && HASH.test(hash))
            files.set(file, hash);
    return { generatedAt, files };
}
export function npmCatalog(fetch) {
    /** A response's body as bytes; a missing file fails as `missing`. */
    async function read(url, signal, missing) {
        let response;
        try {
            response = await fetch(url, { redirect: 'error', headers: { accept: 'application/json' }, signal });
        }
        catch {
            throw new CatalogFailure('unreachable');
        }
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            throw new CatalogFailure(response.status === 404 ? missing : 'unreachable');
        }
        try {
            return new Uint8Array(await response.arrayBuffer());
        }
        catch {
            throw new CatalogFailure('unreachable');
        }
    }
    function json(bytes) {
        try {
            return JSON.parse(new TextDecoder().decode(bytes));
        }
        catch {
            throw new CatalogFailure('invalid');
        }
    }
    return {
        async models(provider, signal) {
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
            const latest = json(await read(REGISTRY, deadline, 'invalid'));
            const version = isRecord(latest) ? latest['version'] : undefined;
            if (typeof version !== 'string' || !VERSION.test(version))
                throw new CatalogFailure('invalid');
            const base = FILES(version);
            const manifest = manifestOf(json(await read(`${base}/.manifest.json`, deadline, 'invalid')));
            const file = `${provider}.json`;
            const hash = manifest.files.get(file);
            if (hash === undefined)
                throw new CatalogFailure('unknown');
            const bytes = await read(`${base}/${encodeURIComponent(file)}`, deadline, 'invalid');
            if (createHash('sha256').update(bytes).digest('hex') !== hash)
                throw new CatalogFailure('invalid');
            const body = json(bytes);
            if (!isRecord(body))
                throw new CatalogFailure('invalid');
            const entries = [];
            for (const group of Object.values(body)) {
                if (!isRecord(group))
                    throw new CatalogFailure('invalid');
                for (const [key, raw] of Object.entries(group))
                    if (key.startsWith(CHAT))
                        entries.push([key.slice(CHAT.length), raw]);
            }
            return { ...readEntries(entries), origin: { source: 'npm', version, generatedAt: manifest.generatedAt } };
        },
    };
}
