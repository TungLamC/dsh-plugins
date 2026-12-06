import Schema from '@deepseek-ai/schemastery';
import { observationTool } from "./bridge/observation.js";
import { NATIVE_COMMAND } from "./native-command.js";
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
        // The settings dsh has no counterpart for: the native model and reasoning effort, and the native mode by its own id.
        scoped.commands.register({
            name: NATIVE_COMMAND,
            description: 'Show or switch the native model, reasoning effort and permission mode',
            input: { hint: 'model <id> [effort] | effort <id> | mode <id>' },
            handler: ({ agent, rawInput }) => scoped.nativeHarness.native(agent, config.harness, rawInput),
        });
    });
}
