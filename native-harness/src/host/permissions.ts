/**
 * Native permission modes and dsh's permission presets, for clients that know only dsh's.
 *
 * The native mode is what a session runs with and the only one stored. dsh's preset of the
 * session mirrors it, so a client that reads dsh's preset shows the right one, and
 * `/permission <preset>` from such a client picks the native mode nearest to that preset.
 */
import type { HarnessId, ModeOption, SelectOutcome } from '../shared/types.ts'

const FULL_ACCESS = 'danger-full-access'
const WORKSPACE = 'workspace-write'

/** dsh preset → native mode. Antigravity's no-prompt mode is the Adapter's own, and its `auto` already carries dsh's name. */
const MODE_OF_PRESET: Readonly<Record<HarnessId, Readonly<Record<string, string>>>> = {
  'claude-code': { [FULL_ACCESS]: 'bypassPermissions', auto: 'auto', [WORKSPACE]: 'default' },
  codex: { [FULL_ACCESS]: 'full-access', auto: 'auto-review', [WORKSPACE]: 'auto' },
  antigravity: { [FULL_ACCESS]: 'skip-permissions', [WORKSPACE]: 'default' },
}

/**
 * The dsh preset that stands for a native mode: full access for the harness's no-prompt
 * mode, the workspace preset for every other. Never dsh's Auto, which would have a model
 * review each approval of a session whose harness decides approvals itself.
 */
export function presetOfMode(harness: HarnessId, mode: string | undefined): string {
  return mode !== undefined && MODE_OF_PRESET[harness][FULL_ACCESS] === mode ? FULL_ACCESS : WORKSPACE
}

/**
 * The native mode a `/permission` argument names. A dsh preset name wins over a native id
 * of the same spelling, because preset names are what generic clients send: `auto` in a
 * Codex session is dsh's Auto (Codex `auto-review`), not Codex's own `auto`.
 */
export function modeOfArgument(harness: HarnessId, argument: string): string {
  return MODE_OF_PRESET[harness][argument] ?? argument
}

/** One session's dsh preset. */
export interface PresetPort {
  current(): string
  /** @throws when the deployment configures no preset of this name. */
  set(name: string): void
}

/** Put dsh's preset on the one that stands for `mode`. A deployment without that preset keeps what it has. */
export function mirrorPreset(harness: HarnessId, mode: string | undefined, presets: PresetPort, log: (message: string) => void): void {
  const preset = presetOfMode(harness, mode)
  try {
    if (presets.current() !== preset) presets.set(preset)
  } catch (error) {
    log(`dsh permission preset stays as it is, ${preset} could not be set: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export interface PermissionCommandDeps {
  harness: HarnessId
  /** The session's native mode, and the modes its harness offers when the catalog can be read. */
  state(): Promise<{ mode?: string; modes?: readonly ModeOption[] }>
  select(mode: string): Promise<SelectOutcome>
  /** Show the modes as a card as well; returns at once. */
  offer?(): void
}
/** dsh's `CommandResult`, without its optional fields. */
export type CommandOutcome = { kind: 'success' | 'error'; text: string }

/**
 * `/permission` in a native session. No argument reports the mode and offers the modes as a
 * card; a dsh preset name or a native mode id switches to it, without the confirmation the
 * composer asks for risky modes.
 */
export async function permissionCommand(argument: string, deps: PermissionCommandDeps): Promise<CommandOutcome> {
  const input = argument.trim()
  const available = async () => {
    const { modes } = await deps.state()
    return modes?.length ? ` (available: ${modes.map((mode) => mode.id).join(', ')})` : ''
  }
  if (!input) {
    const { mode } = await deps.state()
    deps.offer?.()
    return { kind: 'success', text: `mode ${mode ?? 'unknown'}${await available()} / 当前权限模式 ${mode ?? '未知'}` }
  }
  const mode = modeOfArgument(deps.harness, input)
  const { settings, result } = await deps.select(mode)
  if (result.status === 'applied') return { kind: 'success', text: `mode ${settings.mode ?? mode} / 权限模式已切换为 ${settings.mode ?? mode}` }
  if (result.status === 'next-turn')
    return { kind: 'success', text: `mode ${settings.mode ?? mode} from the next turn / 权限模式下一轮起为 ${settings.mode ?? mode}` }
  return { kind: 'error', text: `${result.detail ?? `Cannot switch to ${mode}`}${await available()} / 切换不了这个权限模式` }
}
