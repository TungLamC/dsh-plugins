/**
 * The account of a route whose usage is read with an API key: the key llm-pi-ai
 * sends the route's requests with, found the way llm-pi-ai finds it (the profile's
 * `apiKeyEnv` reference through the credential service, else the key in the
 * route's own record), and the endpoint those requests go to (the profile's
 * `baseURL`, else the one pi-ai ships). A key the route cannot read usage with
 * counts as no account, so nothing shows. A key that llm-pi-ai would only find
 * through pi-ai's environment discovery is never used.
 */
import { createHash } from 'node:crypto';
import { PI_AI } from "../../shared/ids.js";
function member(node, key) {
    return node !== null && typeof node === 'object' && !Array.isArray(node) && Object.hasOwn(node, key) ? node[key] : undefined;
}
function nonEmpty(value) {
    return typeof value === 'string' && value !== '' ? value : undefined;
}
/** A route's profile as llm-pi-ai runs it, read from the live settings of its entry. */
export function piAiProfile(settings, provider) {
    const value = settings?.describe().find(entry => entry.ns === PI_AI)?.value;
    const profile = member(member(value, 'providers'), provider);
    if (profile === undefined)
        return undefined;
    const apiKeyEnv = nonEmpty(member(profile, 'apiKeyEnv'));
    const baseURL = nonEmpty(member(profile, 'baseURL'));
    return { ...apiKeyEnv === undefined ? {} : { apiKeyEnv }, ...baseURL === undefined ? {} : { baseURL } };
}
export function createKeyAccounts(deps) {
    async function find(provider) {
        const route = Object.hasOwn(deps.routes, provider) ? deps.routes[provider] : undefined;
        if (route === undefined)
            return undefined;
        const profile = deps.profile(provider);
        // A profile that names a reference is authenticated by it alone, as llm-pi-ai does.
        const stored = profile?.apiKeyEnv !== undefined
            ? await deps.resolveRef(profile.apiKeyEnv)
            : keyOf(await deps.readRecord(provider));
        // llm-pi-ai trims a stored key before sending it.
        const key = stored?.trim();
        if (key === undefined || key === '' || !route.accepts(key))
            return undefined;
        const baseUrl = profile?.baseURL ?? route.baseUrl;
        if (baseUrl === undefined)
            return undefined;
        // Another key or another endpoint is another account; the hash keeps no part of the key.
        const identity = createHash('sha256').update(JSON.stringify([key, baseUrl])).digest('hex');
        return { identity, token: key, baseUrl };
    }
    return {
        identity: async (provider) => (await find(provider))?.identity,
        resolve: async (provider) => find(provider),
    };
}
function keyOf(record) {
    return record?.kind === 'api-key' ? record.key : undefined;
}
