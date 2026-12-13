import { HARNESS_NAMES, object, } from "../shared/types.js";
export const NATIVE_COMMAND = 'native';
const USAGE = 'usage 用法: /native model <id> [effort] | /native effort <id> | /native mode <id>';
const LINE = /^\/native(?:[ \t]+(.*))?$/i;
/**
 * The argument of a message that is the `/native` command, or undefined for any other
 * message. Only one line of plain text a person typed counts: text with attachments, more
 * lines, or another producer's message goes to the harness as it is.
 */
export function nativeArgument(message) {
    const kind = object(message.source).kind;
    if (kind !== undefined && kind !== 'user' && kind !== 'user-rpc')
        return undefined;
    if (!message.content.length || message.content.some((block) => block.type !== 'text'))
        return undefined;
    return lineArgument(message.content.map((block) => (block.type === 'text' ? block.text : '')).join(''));
}
/** The argument of text that is the `/native` command on one line, or undefined for any other text. */
function lineArgument(text) {
    const match = LINE.exec(text.trim());
    return match ? (match[1] ?? '').trim() : undefined;
}
/**
 * The `/native` lines a text leads with, as their arguments in order, and the text that follows them.
 * A scheduled task has no turn of its own to send such a line in before its work starts, so it
 * writes them on top of its instruction. Blank lines before and between them are skipped.
 */
export function leadingNative(text) {
    const lines = text.split('\n');
    const setup = [];
    let next = 0;
    for (; next < lines.length; next++) {
        const line = lines[next];
        if (!line.trim())
            continue;
        const argument = lineArgument(line);
        if (argument === undefined)
            break;
        setup.push(argument);
    }
    return { setup, rest: lines.slice(next).join('\n').trim() };
}
/** Whether a `/native` argument names a value to switch to, rather than asking what there is. */
export function namesValue(argument) {
    return argument.trim().split(/\s+/).filter(Boolean).length > 1;
}
/** The option a typed value names: its id, else an id or name that differs only in case when exactly one does. */
function find(options, value) {
    const exact = options.find((option) => option.id === value);
    if (exact)
        return exact;
    const lower = value.toLowerCase();
    const loose = options.filter((option) => option.id.toLowerCase() === lower || option.name.toLowerCase() === lower);
    return loose.length === 1 ? loose[0] : undefined;
}
const ids = (options) => options.map((option) => option.id).join(', ');
const CURRENT = 'current 当前';
/** One option per id; the label is the id, which is what the command takes. */
function choicesOf(harness, word, title, question, options, current) {
    return {
        header: `${HARNESS_NAMES[harness]} · ${title}`,
        question,
        options: options.map((option) => {
            const description = [...(option.name !== option.id ? [option.name] : []), ...(option.id === current ? [CURRENT] : [])].join(' · ');
            return { label: option.id, ...(description ? { description } : {}) };
        }),
        argument: (label) => (options.some((option) => option.id === label) ? `${word} ${label}` : undefined),
    };
}
const modelChoices = (harness, models, current) => choicesOf(harness, 'model', 'Model 模型', 'Switch to which model? / 切换到哪个模型？', models, current);
const effortChoices = (harness, efforts, current) => choicesOf(harness, 'effort', 'Effort 推理等级', 'Which reasoning effort? / 用哪个推理等级？', efforts, current);
const modeChoices = (harness, modes, current) => choicesOf(harness, 'mode', 'Mode 权限模式', 'Which permission mode? / 用哪个权限模式？', modes, current);
/** Which setting to change: each option opens that setting's own choices. */
function settingChoices(harness, settings, has) {
    const options = [
        ...(has.models ? [{ label: 'model', description: `Model 模型 · ${settings.model ?? 'default'}` }] : []),
        ...(has.efforts ? [{ label: 'effort', description: `Effort 推理等级 · ${settings.effort ?? 'default'}` }] : []),
        ...(has.modes ? [{ label: 'mode', description: `Mode 权限模式 · ${settings.mode ?? 'unknown'}` }] : []),
    ];
    if (!options.length)
        return undefined;
    return {
        header: `${HARNESS_NAMES[harness]} · Settings 设置`,
        question: 'Change which setting? / 要改哪一项？',
        options,
        argument: (label) => (options.some((option) => option.label === label) ? label : undefined),
    };
}
function summary(settings) {
    return [
        `model ${settings.model ?? 'default'}`,
        ...(settings.effort ? [`effort ${settings.effort}`] : []),
        ...(settings.mode ? [`mode ${settings.mode}`] : []),
    ].join(' · ');
}
function outcome({ settings, result }, fallback) {
    if (result.status === 'applied')
        return { kind: 'success', text: summary(settings) };
    if (result.status === 'next-turn')
        return { kind: 'success', text: `${summary(settings)} (from the next turn / 下一轮起生效)` };
    return { kind: 'error', text: result.detail ?? fallback };
}
/** Run one `/native` line; `argument` is what follows the command name. */
export async function nativeCommand(argument, deps) {
    const [word = '', ...rest] = argument.trim().split(/\s+/).filter(Boolean);
    const view = await deps.view();
    const models = view.models ?? [];
    const modes = view.modes ?? [];
    const current = models.find((model) => model.id === view.settings.model);
    switch (word.toLowerCase()) {
        case '':
        case 'status': {
            // `status` is the reply alone; the bare command also asks what to change.
            const choices = word ? undefined : settingChoices(deps.harness, view.settings, { models: models.length > 0, efforts: !!current?.efforts.length, modes: modes.length > 0 });
            if (choices)
                deps.offer?.(choices);
            return {
                kind: 'success',
                text: [
                    `${HARNESS_NAMES[deps.harness]} · ${summary(view.settings)}`,
                    ...(models.length ? [`models 可选模型: ${ids(models)}`] : []),
                    ...(current?.efforts.length ? [`efforts 推理等级: ${ids(current.efforts)}`] : []),
                    ...(modes.length ? [`modes 权限模式: ${ids(modes)}`] : []),
                    USAGE,
                ].join('\n'),
            };
        }
        case 'model':
        case 'models': {
            const [value, level] = rest;
            if (!value) {
                if (!models.length)
                    return { kind: 'error', text: 'The model list is not available right now. / 暂时读不到模型列表。' };
                const lines = models.map((model) => {
                    const efforts = model.efforts.length ? ` (efforts: ${ids(model.efforts)})` : '';
                    return `${model.id === view.settings.model ? '* ' : '  '}${model.id}${model.name !== model.id ? ` — ${model.name}` : ''}${efforts}`;
                });
                deps.offer?.(modelChoices(deps.harness, models, view.settings.model));
                return { kind: 'success', text: [`models 可选模型 (* current 当前):`, ...lines].join('\n') };
            }
            // Without a catalog the pick goes to the harness as typed; it rejects what it does not know.
            const model = models.length ? find(models, value) : { id: value, name: value, efforts: [] };
            if (!model)
                return { kind: 'error', text: `Unknown model ${value} (available: ${ids(models)}) / 没有这个模型` };
            let effort;
            if (level) {
                const picked = model.efforts.length ? find(model.efforts, level) : { id: level, name: level };
                if (!picked)
                    return { kind: 'error', text: `${model.id} has no effort ${level} (available: ${ids(model.efforts)}) / 这个模型没有这个推理等级` };
                effort = picked.id;
            }
            return outcome(await deps.select({ model: model.id, ...(effort ? { effort } : {}) }), `Cannot switch to ${model.id} / 切换不了这个模型`);
        }
        case 'effort': {
            const [level] = rest;
            const efforts = current?.efforts ?? [];
            if (!level) {
                if (efforts.length)
                    deps.offer?.(effortChoices(deps.harness, efforts, view.settings.effort));
                return {
                    kind: 'success',
                    text: `effort ${view.settings.effort ?? 'default'}${efforts.length ? ` (available: ${ids(efforts)})` : ''} / 当前推理等级`,
                };
            }
            const picked = efforts.length ? find(efforts, level) : { id: level, name: level };
            if (!picked) {
                return { kind: 'error', text: `${view.settings.model ?? 'This model'} has no effort ${level} (available: ${ids(efforts)}) / 当前模型没有这个推理等级` };
            }
            return outcome(await deps.select({ effort: picked.id }), `Cannot switch to effort ${picked.id} / 切换不了这个推理等级`);
        }
        case 'mode': {
            const [value] = rest;
            if (!value) {
                if (modes.length)
                    deps.offer?.(modeChoices(deps.harness, modes, view.settings.mode));
                return { kind: 'success', text: `mode ${view.settings.mode ?? 'unknown'}${modes.length ? ` (available: ${ids(modes)})` : ''} / 当前权限模式` };
            }
            const picked = modes.length ? find(modes, value) : { id: value, name: value };
            if (!picked)
                return { kind: 'error', text: `Unknown mode ${value} (available: ${ids(modes)}) / 没有这个权限模式` };
            return outcome(await deps.select({ mode: picked.id }), `Cannot switch to mode ${picked.id} / 切换不了这个权限模式`);
        }
        default:
            return { kind: 'error', text: `Unknown /native ${word} / 不认识的子命令\n${USAGE}` };
    }
}
