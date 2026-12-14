/**
 * The models row's Remote contract: refresh a built-in pi-ai route's model list
 * from the newest pi-ai catalog, or reset it to the list dsh ships. A preview lists
 * what changes and which catalog it was made from; applying it writes the route's
 * settings.
 */
import { z } from 'zod';
import { MODULE, modelId, providerId, SERVICE } from "./ids.js";
import { defineRemote } from "./remote.js";
/** Where each source is read, as shown on the card; `url` opens it in a browser. */
export const CATALOG_SOURCES = {
    'pi.dev': { label: 'pi.dev', url: route => `https://pi.dev/api/models/providers/${encodeURIComponent(route)}` },
    npm: { label: 'npm @earendil-works/pi-ai', url: () => 'https://www.npmjs.com/package/@earendil-works/pi-ai' },
};
/** The routes whose context windows are adjusted against what their own service allows. */
export const CONTEXT_PROVIDERS = ['openai-codex'];
export function hasContextLimits(provider) {
    return CONTEXT_PROVIDERS.includes(provider);
}
const ids = z.array(modelId).max(1000);
export const MODELS_REMOTE = defineRemote(MODULE.models, SERVICE.models, {
    preview: { params: [['provider', providerId]], signal: true },
    apply: { params: [['previewId', z.uuid()], ['choice', z.strictObject({ add: ids, keep: ids })]] },
    previewReset: { params: [['provider', providerId]] },
    applyReset: { params: [['previewId', z.uuid()]] },
    context: { params: [['provider', providerId]], signal: true },
    setContext: {
        params: [['provider', providerId], ['change', z.strictObject({
                    model: modelId,
                    contextWindow: z.union([z.number().int().min(1).max(100_000_000), z.null()]).optional(),
                    thresholdRatio: z.union([z.number().gt(0).lte(1), z.null()]).optional(),
                    headroomTokens: z.union([z.number().int().min(1).max(100_000_000), z.null()]).optional(),
                    revision: z.number().int().min(0),
                    stamp: z.string().max(128).optional(),
                })]],
    },
});
