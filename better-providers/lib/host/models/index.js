/**
 * The models row: the `betterProvidersModels` Remote service the Models page calls
 * to refresh a built-in pi-ai route's model list (sync.ts) from the newest
 * (newest.ts) of pi.dev's catalog (pi-dev.ts) and the latest npm release's
 * (npm.ts) against the catalog dsh serves (local.ts), or to reset it to that
 * catalog (reset.ts), writing the route's settings (settings.ts). Both need this
 * plugin to load dsh's own pi-ai: another copy may ship another catalog.
 *
 * On the Codex route it also adjusts each model's context window within what
 * Codex allows the signed-in account (codex-limits.ts), and dsh's compaction on
 * it (context.ts, compaction-settings.ts).
 */
var __runInitializers = (this && this.__runInitializers) || function (thisArg, initializers, value) {
    var useValue = arguments.length > 2;
    for (var i = 0; i < initializers.length; i++) {
        value = useValue ? initializers[i].call(thisArg, value) : initializers[i].call(thisArg);
    }
    return useValue ? value : void 0;
};
var __esDecorate = (this && this.__esDecorate) || function (ctor, descriptorIn, decorators, contextIn, initializers, extraInitializers) {
    function accept(f) { if (f !== void 0 && typeof f !== "function") throw new TypeError("Function expected"); return f; }
    var kind = contextIn.kind, key = kind === "getter" ? "get" : kind === "setter" ? "set" : "value";
    var target = !descriptorIn && ctor ? contextIn["static"] ? ctor : ctor.prototype : null;
    var descriptor = descriptorIn || (target ? Object.getOwnPropertyDescriptor(target, contextIn.name) : {});
    var _, done = false;
    for (var i = decorators.length - 1; i >= 0; i--) {
        var context = {};
        for (var p in contextIn) context[p] = p === "access" ? {} : contextIn[p];
        for (var p in contextIn.access) context.access[p] = contextIn.access[p];
        context.addInitializer = function (f) { if (done) throw new TypeError("Cannot add initializers after decoration has completed"); extraInitializers.push(accept(f || null)); };
        var result = (0, decorators[i])(kind === "accessor" ? { get: descriptor.get, set: descriptor.set } : descriptor[key], context);
        if (kind === "accessor") {
            if (result === void 0) continue;
            if (result === null || typeof result !== "object") throw new TypeError("Object expected");
            if (_ = accept(result.get)) descriptor.get = _;
            if (_ = accept(result.set)) descriptor.set = _;
            if (_ = accept(result.init)) initializers.unshift(_);
        }
        else if (_ = accept(result)) {
            if (kind === "field") initializers.unshift(_);
            else descriptor[key] = _;
        }
    }
    if (target) Object.defineProperty(target, contextIn.name, descriptor);
    done = true;
};
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import { SERVICE } from "../../shared/ids.js";
import { MODELS_REMOTE, } from "../../shared/models.wire.js";
import { nodeLocator, piAiIdentity } from "../kit/pi-ai-identity.js";
import { grantsOf } from "../kit/pi-ai-record.js";
import { guard, Refusal } from "../kit/refusal.js";
import { createSignIns } from "../kit/sign-ins.js";
import { registerHost } from "../kit/typert.js";
import { codexLimits, LimitsFailure } from "./codex-limits.js";
import { compactionSettings } from "./compaction-settings.js";
import { createContextService } from "./context.js";
import { installedCatalog } from "./local.js";
import { newestCatalog } from "./newest.js";
import { npmCatalog } from "./npm.js";
import { piDevCatalog } from "./pi-dev.js";
import { createCatalogReset } from "./reset.js";
import { routeSettings } from "./settings.js";
import { createCatalogSync } from "./sync.js";
let BetterProvidersModels = (() => {
    let _classSuper = TypertRemoteService;
    let _instanceExtraInitializers = [];
    let _preview_decorators;
    let _apply_decorators;
    let _previewReset_decorators;
    let _applyReset_decorators;
    let _context_decorators;
    let _setContext_decorators;
    return class BetterProvidersModels extends _classSuper {
        static {
            const _metadata = typeof Symbol === "function" && Symbol.metadata ? Object.create(_classSuper[Symbol.metadata] ?? null) : void 0;
            _preview_decorators = [Remote];
            _apply_decorators = [Remote];
            _previewReset_decorators = [Remote];
            _applyReset_decorators = [Remote];
            _context_decorators = [Remote];
            _setContext_decorators = [Remote];
            __esDecorate(this, null, _preview_decorators, { kind: "method", name: "preview", static: false, private: false, access: { has: obj => "preview" in obj, get: obj => obj.preview }, metadata: _metadata }, null, _instanceExtraInitializers);
            __esDecorate(this, null, _apply_decorators, { kind: "method", name: "apply", static: false, private: false, access: { has: obj => "apply" in obj, get: obj => obj.apply }, metadata: _metadata }, null, _instanceExtraInitializers);
            __esDecorate(this, null, _previewReset_decorators, { kind: "method", name: "previewReset", static: false, private: false, access: { has: obj => "previewReset" in obj, get: obj => obj.previewReset }, metadata: _metadata }, null, _instanceExtraInitializers);
            __esDecorate(this, null, _applyReset_decorators, { kind: "method", name: "applyReset", static: false, private: false, access: { has: obj => "applyReset" in obj, get: obj => obj.applyReset }, metadata: _metadata }, null, _instanceExtraInitializers);
            __esDecorate(this, null, _context_decorators, { kind: "method", name: "context", static: false, private: false, access: { has: obj => "context" in obj, get: obj => obj.context }, metadata: _metadata }, null, _instanceExtraInitializers);
            __esDecorate(this, null, _setContext_decorators, { kind: "method", name: "setContext", static: false, private: false, access: { has: obj => "setContext" in obj, get: obj => obj.setContext }, metadata: _metadata }, null, _instanceExtraInitializers);
            if (_metadata) Object.defineProperty(this, Symbol.metadata, { enumerable: true, configurable: true, writable: true, value: _metadata });
        }
        static inject = [SERVICE.main, 'typert', 'settings', 'llm', 'credentials'];
        /** Undefined when this plugin loads another pi-ai than dsh does. */
        parts = __runInitializers(this, _instanceExtraInitializers);
        constructor(ctx) {
            super(ctx, SERVICE.models);
            registerHost(ctx, MODELS_REMOTE);
            const identity = piAiIdentity(nodeLocator(specifier => import.meta.resolve(specifier)));
            if (!identity.shared) {
                ctx.logger.warn('better-providers-models: model refresh and reset are off because this plugin does not load dsh\'s pi-ai (%s)', identity.detail);
                this.parts = undefined;
                return;
            }
            const installed = installedCatalog();
            // The settings service writes through the configuration editor, so it is there whenever settings is.
            const settings = routeSettings({ settings: ctx.settings, editor: ctx.get('configEditor') });
            // The global fetch, so dsh's NODE_USE_ENV_PROXY applies.
            const fetch = (input, init) => globalThis.fetch(input, init);
            const remote = newestCatalog([['pi.dev', piDevCatalog(fetch)], ['npm', npmCatalog(fetch)]], (source, provider, error) => {
                ctx.logger.warn('better-providers-models: the %s catalog of %s could not be read (%s); using the other', source, provider, error instanceof Error ? error.message : String(error));
            });
            const signIns = createSignIns({
                grants: grantsOf(ctx.credentials),
                provider: id => id === 'openai-codex' ? openaiCodexProvider() : undefined,
                fail: code => new LimitsFailure(code === 'refresh-failed' ? 'auth-expired' : 'unreachable'),
            });
            const limits = codexLimits({ fetch });
            this.parts = {
                sync: createCatalogSync({ remote, installed, settings }),
                reset: createCatalogReset({ installed, settings }),
                context: createContextService({
                    installed,
                    settings,
                    compaction: compactionSettings(ctx.get('configEditor')),
                    served: {
                        async list(provider, signal) {
                            const listed = await ctx.llm.listModels(provider);
                            const served = [];
                            for (const model of listed) {
                                // A model llm-pi-ai cannot describe is not one whose window can be set.
                                const info = await ctx.llm.resolveModelInfo(provider, model.id, signal).catch(() => undefined);
                                if (info?.context === undefined)
                                    continue;
                                served.push({ id: model.id, name: model.name, contextWindow: info.context.contextWindow, reservedOutput: info.defaultMaxTokens ?? 0 });
                            }
                            return served;
                        },
                    },
                    limits: {
                        async read(provider, signal) {
                            try {
                                const auth = await signIns.resolve(provider, signal);
                                if (auth === undefined)
                                    return { status: 'signed-out' };
                                return { status: 'read', limits: await limits.read(auth, signal) };
                            }
                            catch (error) {
                                signal.throwIfAborted();
                                if (error instanceof LimitsFailure)
                                    return { status: 'failed', reason: error.code };
                                throw error;
                            }
                        },
                    },
                }),
            };
        }
        running() {
            if (this.parts === undefined)
                throw new Refusal('pi-ai-mismatch');
            return this.parts;
        }
        async preview(provider, signal) {
            return guard(() => this.running().sync.preview(provider, signal));
        }
        async apply(previewId, choice) {
            return guard(() => this.running().sync.apply(previewId, choice));
        }
        async previewReset(provider) {
            return guard(() => this.running().reset.preview(provider));
        }
        async applyReset(previewId) {
            return guard(() => this.running().reset.apply(previewId));
        }
        async context(provider, signal) {
            return guard(() => this.running().context.view(provider, signal));
        }
        async setContext(provider, change) {
            return guard(() => this.running().context.change(provider, change, new AbortController().signal));
        }
    };
})();
export default BetterProvidersModels;
