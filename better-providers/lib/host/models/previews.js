/** The previews a row holds until one is applied: each for ten minutes, the eight newest. */
/** How long a preview can be applied. */
const PREVIEW_TTL_MS = 10 * 60_000;
/** Previews kept at once; the oldest goes first. */
const PREVIEW_LIMIT = 8;
export function previewStore(now) {
    const previews = new Map();
    const expired = (entry) => now() - entry.createdAt > PREVIEW_TTL_MS;
    return {
        hold(id, snapshot) {
            for (const [key, entry] of previews)
                if (expired(entry))
                    previews.delete(key);
            previews.set(id, { snapshot, createdAt: now() });
            while (previews.size > PREVIEW_LIMIT)
                previews.delete(previews.keys().next().value);
        },
        held(id) {
            const entry = previews.get(id);
            if (entry === undefined)
                return undefined;
            if (expired(entry)) {
                previews.delete(id);
                return undefined;
            }
            return entry.snapshot;
        },
        drop(id) {
            previews.delete(id);
        },
    };
}
