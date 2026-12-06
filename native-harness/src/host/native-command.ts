/**
 * `/native`: a native session's own settings, for clients that have no controls for them.
 *
 * It comes in two ways. dsh's command registry runs it for clients that list and execute
 * commands (the preset entry registers it in the preset's scope). A client that sends a
 * slash line it does not know as an ordinary prompt reaches it too: a NativeAgent answers a
 * message that is this command itself, and the harness never sees it.
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  HARNESS_NAMES,
  object,
  type HarnessId,
  type HarnessSettings,
  type ModeOption,
  type ModelOption,
  type SelectOutcome,
  type SettingsChange,
} from '../shared/types.ts'
import type { CommandOutcome } from './permissions.ts'

export const NATIVE_COMMAND = 'native'

const USAGE = 'usage 用法: /native model <id> [effort] | /native effort <id> | /native mode <id>'
const LINE = /^\/native(?:[ \t]+(.*))?$/i

/**
 * The argument of a message that is the `/native` command, or undefined for any other
 * message. Only one line of plain text a person typed counts: text with attachments, more
 * lines, or another producer's message goes to the harness as it is.
 */
export function nativeArgument(message: { content: readonly ContentBlock[]; source?: unknown }): string | undefined {
  const kind = object(message.source).kind
  if (kind !== undefined && kind !== 'user' && kind !== 'user-rpc') return undefined
  if (!message.content.length || message.content.some((block) => block.type !== 'text')) return undefined
  const text = message.content.map((block) => (block.type === 'text' ? block.text : '')).join('').trim()
  const match = LINE.exec(text)
  return match ? (match[1] ?? '').trim() : undefined
}

export interface NativeCommandDeps {
  harness: HarnessId
  /** What the session runs with, and its harness's catalog when that can be read. */
  view(): Promise<{ settings: HarnessSettings; models?: readonly ModelOption[]; modes?: readonly ModeOption[] }>
  select(change: SettingsChange): Promise<SelectOutcome>
}

type Option = { id: string; name: string }

/** The option a typed value names: its id, else an id or name that differs only in case when exactly one does. */
function find<T extends Option>(options: readonly T[], value: string): T | undefined {
  const exact = options.find((option) => option.id === value)
  if (exact) return exact
  const lower = value.toLowerCase()
  const loose = options.filter((option) => option.id.toLowerCase() === lower || option.name.toLowerCase() === lower)
  return loose.length === 1 ? loose[0] : undefined
}

const ids = (options: readonly Option[]) => options.map((option) => option.id).join(', ')

function summary(settings: HarnessSettings): string {
  return [
    `model ${settings.model ?? 'default'}`,
    ...(settings.effort ? [`effort ${settings.effort}`] : []),
    ...(settings.mode ? [`mode ${settings.mode}`] : []),
  ].join(' · ')
}

function outcome({ settings, result }: SelectOutcome, fallback: string): CommandOutcome {
  if (result.status === 'applied') return { kind: 'success', text: summary(settings) }
  if (result.status === 'next-turn') return { kind: 'success', text: `${summary(settings)} (from the next turn / 下一轮起生效)` }
  return { kind: 'error', text: result.detail ?? fallback }
}

/** Run one `/native` line; `argument` is what follows the command name. */
export async function nativeCommand(argument: string, deps: NativeCommandDeps): Promise<CommandOutcome> {
  const [word = '', ...rest] = argument.trim().split(/\s+/).filter(Boolean)
  const view = await deps.view()
  const models = view.models ?? []
  const modes = view.modes ?? []
  const current = models.find((model) => model.id === view.settings.model)
  switch (word.toLowerCase()) {
    case '':
    case 'status':
      return {
        kind: 'success',
        text: [
          `${HARNESS_NAMES[deps.harness]} · ${summary(view.settings)}`,
          ...(models.length ? [`models 可选模型: ${ids(models)}`] : []),
          ...(current?.efforts.length ? [`efforts 推理等级: ${ids(current.efforts)}`] : []),
          ...(modes.length ? [`modes 权限模式: ${ids(modes)}`] : []),
          USAGE,
        ].join('\n'),
      }
    case 'model':
    case 'models': {
      const [value, level] = rest
      if (!value) {
        if (!models.length) return { kind: 'error', text: 'The model list is not available right now. / 暂时读不到模型列表。' }
        const lines = models.map((model) => {
          const efforts = model.efforts.length ? ` (efforts: ${ids(model.efforts)})` : ''
          return `${model.id === view.settings.model ? '* ' : '  '}${model.id}${model.name !== model.id ? ` — ${model.name}` : ''}${efforts}`
        })
        return { kind: 'success', text: [`models 可选模型 (* current 当前):`, ...lines].join('\n') }
      }
      // Without a catalog the pick goes to the harness as typed; it rejects what it does not know.
      const model = models.length ? find(models, value) : { id: value, name: value, efforts: [] }
      if (!model) return { kind: 'error', text: `Unknown model ${value} (available: ${ids(models)}) / 没有这个模型` }
      let effort: string | undefined
      if (level) {
        const picked = model.efforts.length ? find(model.efforts, level) : { id: level, name: level }
        if (!picked) return { kind: 'error', text: `${model.id} has no effort ${level} (available: ${ids(model.efforts)}) / 这个模型没有这个推理等级` }
        effort = picked.id
      }
      return outcome(await deps.select({ model: model.id, ...(effort ? { effort } : {}) }), `Cannot switch to ${model.id} / 切换不了这个模型`)
    }
    case 'effort': {
      const [level] = rest
      const efforts = current?.efforts ?? []
      if (!level) {
        return {
          kind: 'success',
          text: `effort ${view.settings.effort ?? 'default'}${efforts.length ? ` (available: ${ids(efforts)})` : ''} / 当前推理等级`,
        }
      }
      const picked = efforts.length ? find(efforts, level) : { id: level, name: level }
      if (!picked) {
        return { kind: 'error', text: `${view.settings.model ?? 'This model'} has no effort ${level} (available: ${ids(efforts)}) / 当前模型没有这个推理等级` }
      }
      return outcome(await deps.select({ effort: picked.id }), `Cannot switch to effort ${picked.id} / 切换不了这个推理等级`)
    }
    case 'mode': {
      const [value] = rest
      if (!value) {
        return { kind: 'success', text: `mode ${view.settings.mode ?? 'unknown'}${modes.length ? ` (available: ${ids(modes)})` : ''} / 当前权限模式` }
      }
      const picked = modes.length ? find(modes, value) : { id: value, name: value }
      if (!picked) return { kind: 'error', text: `Unknown mode ${value} (available: ${ids(modes)}) / 没有这个权限模式` }
      return outcome(await deps.select({ mode: picked.id }), `Cannot switch to mode ${picked.id} / 切换不了这个权限模式`)
    }
    default:
      return { kind: 'error', text: `Unknown /native ${word} / 不认识的子命令\n${USAGE}` }
  }
}
