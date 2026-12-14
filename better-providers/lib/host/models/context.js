/**
 * Adjusting the context windows of a route whose service says how large they may
 * be (Codex). A view lists the models as dsh serves them beside the window Codex
 * uses by default and the largest it allows; a change writes one model's window
 * into the route's settings, in its own list when it has one and as an override
 * otherwise.
 *
 * Going back to the default removes what this wrote where the installed catalog
 * describes the model with Codex's default, and writes Codex's default otherwise:
 * a model the installed catalog does not describe would fall back to llm-pi-ai's
 * generic window.
 *
 * The ports are declared here: the models dsh serves and the service's limits; the
 * route's settings and the installed catalog are the refresh's (sync.ts).
 */
import { isDeepStrictEqual } from 'node:util';
import { compactionPoint } from "../../shared/compaction.js";
import { hasContextLimits } from "../../shared/models.wire.js";
import { Refusal } from "../kit/refusal.js";
import { refusedWrite, WriteFailure } from "./sync.js";
/** Whether the route's settings state a window for a model. */
function windowSet(profile, model) {
    const listed = profile?.models !== undefined && profile.models.length > 0;
    const entry = listed ? profile.models.find(item => item.id === model) : profile?.modelOverrides?.[model];
    return entry?.contextWindow !== undefined;
}
/** The route's fields with one model's window set, or removed; undefined when nothing changes. */
function windowFields(profile, model, target) {
    const place = (entry) => {
        const next = { ...entry };
        if (target === 'unset')
            delete next.contextWindow;
        else
            next.contextWindow = target;
        return next;
    };
    if (profile?.models !== undefined && profile.models.length > 0) {
        const models = profile.models.map(entry => entry.id === model ? place(entry) : entry);
        return isDeepStrictEqual(models, profile.models) ? undefined : { models };
    }
    const before = profile?.modelOverrides ?? {};
    const overrides = { ...before };
    const own = place(overrides[model] ?? {});
    if (Object.keys(own).length > 0)
        overrides[model] = own;
    else
        delete overrides[model];
    if (isDeepStrictEqual(overrides, before))
        return undefined;
    return { modelOverrides: Object.keys(overrides).length > 0 ? overrides : null };
}
export function createContextService(deps) {
    async function served(provider, signal) {
        if (!hasContextLimits(provider))
            throw new Refusal('no-context-limits', provider);
        if (deps.installed.route(provider) === undefined)
            throw new Refusal('unsupported', provider);
        return deps.served.list(provider, signal);
    }
    return {
        async view(provider, signal) {
            const [models, state, limits] = await Promise.all([served(provider, signal), deps.settings.read(provider), deps.limits.read(provider, signal)]);
            return {
                provider,
                models: models.map((model) => {
                    const codex = limits.status === 'read' ? limits.limits.models.get(model.id) : undefined;
                    const locked = limits.status !== 'read' ? undefined
                        : codex === undefined ? 'not-listed'
                            : (codex.maxWindow ?? codex.defaultWindow) <= codex.defaultWindow ? 'fixed'
                                : undefined;
                    return {
                        id: model.id,
                        name: model.name,
                        contextWindow: model.contextWindow,
                        reservedOutput: model.reservedOutput,
                        windowSet: windowSet(state.profile, model.id),
                        ...codex === undefined ? {} : { codex },
                        ...locked === undefined ? {} : { locked },
                    };
                }),
                limits: limits.status === 'read' ? { status: 'read', clientVersion: limits.limits.clientVersion } : limits,
                revision: state.revision,
                firstWrite: state.firstWrite,
                ...state.blocked === undefined ? {} : { blocked: state.blocked },
            };
        },
        async change(provider, change, signal) {
            const model = (await served(provider, signal)).find(item => item.id === change.model);
            if (model === undefined)
                throw new Refusal('unknown-model', change.model);
            const state = await deps.settings.read(provider);
            if (state.revision !== change.revision)
                return { status: 'stale' };
            const installed = deps.installed.route(provider).models.get(model.id)?.contextWindow;
            const limits = await deps.limits.read(provider, signal);
            const codex = limits.status === 'read' ? limits.limits.models.get(model.id) : undefined;
            let target;
            if (change.contextWindow === null) {
                if (installed !== undefined && (codex === undefined || installed === codex.defaultWindow))
                    target = 'unset';
                else if (codex !== undefined)
                    target = codex.defaultWindow;
                else
                    throw new Refusal('no-default', model.id);
            }
            else {
                if (limits.status !== 'read')
                    throw new Refusal('limits-unknown', model.id);
                if (codex === undefined)
                    throw new Refusal('window-locked', model.id);
                if (change.contextWindow > (codex.maxWindow ?? codex.defaultWindow))
                    throw new Refusal('window-too-large', model.id);
                if (!compactionPoint(change.contextWindow, model.reservedOutput).ok)
                    throw new Refusal('window-too-small', model.id);
                target = change.contextWindow === installed ? 'unset' : change.contextWindow;
            }
            const fields = windowFields(state.profile, model.id, target);
            if (fields === undefined)
                return { status: 'unchanged' };
            if (state.blocked !== undefined)
                return { status: 'blocked', reason: state.blocked };
            try {
                await deps.settings.write(provider, fields, state.revision);
            }
            catch (error) {
                if (!(error instanceof WriteFailure))
                    throw error;
                return refusedWrite(error);
            }
            return { status: 'applied' };
        },
    };
}
