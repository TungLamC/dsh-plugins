import Schema from '@deepseek-ai/schemastery';
import { observationTool } from "./bridge/observation.js";
export const name = 'native-harness-preset';
export const inject = ['tools', 'nativeHarness'];
export const Config = Schema.object({
    harness: Schema.union(['claude-code', 'codex', 'antigravity']).required(),
});
export function apply(ctx, config) {
    ctx.effect(() => ctx.tools.register(observationTool(ctx.nativeHarness.bridge)));
    // Registered from the preset's scope, so it shadows dsh's own `/permission` for this preset's sessions only.
    // A client that knows only dsh's presets sends `/permission <preset>`; here that switches the native mode.
    ctx.inject(['commands'], (scoped) => {
        scoped.commands.register({
            name: 'permission',
            description: 'Switch the native permission mode (a native mode id, or a dsh preset name for the nearest mode)',
            input: { hint: '<mode>' },
            handler: ({ agent, rawInput }) => scoped.nativeHarness.permission(agent, config.harness, rawInput),
        });
    });
}
