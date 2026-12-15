/** Which dsh messages are user input for the native harness, and how they become one NativeInput. */
import { fileHandleText, type ContentBlock, type FileBlock, type ImageBlock, type RequestMessage } from '@deepseek-ai/dsh-llm'
import { object } from '../../shared/types.ts'
import type { NativeCommand } from '../../shared/types.ts'
import type { NativeImage, NativeInput } from '../harness/types.ts'

export interface PendingInput {
  /** dsh MessageId; request-only inputs without one are never deduplicated. */
  id: string | undefined
  content: readonly ContentBlock[]
}

/**
 * User input is what a person or a peer session typed, a task the person
 * scheduled, plus the snapshot of sessions the user `@`-referenced, which dsh
 * attaches right behind the message as background for the model. Other
 * producer-owned context (notices, approvals, skill catalogs, model-switch
 * markers, runtime context) is never an instruction to the native harness.
 */
export function isForwardable(source: unknown): boolean {
  const value = object(source)
  if (value.kind === undefined || value.kind === 'user' || value.kind === 'user-rpc') return true
  if (value.kind === 'session-reference' || value.kind === 'schedule') return true
  return value.kind === 'agent-message' && value.form === 'relay'
}

/** Whether dsh's Schedule delivered this message: the reminder of a task that came due. */
export function isScheduled(source: unknown): boolean {
  return object(source).kind === 'schedule'
}

const REMINDER = '[SCHEDULE REMINDER]'
const REMINDER_PROMPT = 'reminder_prompt_json: '

/**
 * The instruction of the task a scheduled message reminds of: what the person
 * wrote as the task, without dsh's framing around it. Undefined when the
 * content is not one reminder as dsh's Schedule frames it (first line the
 * marker, last line the instruction as a JSON string): several tasks that
 * came due together share one message of another shape, a reminder that
 * carries a source's observation ends with that instead, and a later dsh may
 * frame it differently. Such a message is user input all the same and goes to
 * the harness as dsh wrote it.
 */
export function scheduledPrompt(content: readonly ContentBlock[]): string | undefined {
  if (!content.length || content.some((block) => block.type !== 'text')) return undefined
  const lines = content.map((block) => (block.type === 'text' ? block.text : '')).join('').split('\n')
  const last = lines.at(-1)!
  if (lines.length < 2 || lines[0] !== REMINDER || !last.startsWith(REMINDER_PROMPT)) return undefined
  try {
    const prompt: unknown = JSON.parse(last.slice(REMINDER_PROMPT.length))
    return typeof prompt === 'string' ? prompt : undefined
  } catch {
    return undefined
  }
}

/** User messages after the latest assistant message, in order. */
export function pendingInputs(messages: readonly RequestMessage[]): PendingInput[] {
  const after = messages.findLastIndex((message) => message.role === 'assistant')
  const result: PendingInput[] = []
  for (const message of messages.slice(after + 1)) {
    if (message.role !== 'user' || !isForwardable(message.source)) continue
    const id = 'id' in message && typeof message.id === 'string' ? message.id : undefined
    result.push({ id, content: message.content })
  }
  return result
}

/**
 * The text that stands for a file in a native input: the one dsh gives its own
 * agents, naming the file, its size and where the stored copy is. The harness
 * runs on the host, so the path is the host's. A file the store has no path
 * for, or whose reference it refuses, still gets its text, which then says the
 * file cannot be read here.
 */
export function fileText(ref: FileBlock['attachment'], hostPath: (ref: FileBlock['attachment']) => string | undefined): string {
  let path: string | undefined
  try {
    path = hostPath(ref)
  } catch {
    path = undefined
  }
  return fileHandleText(ref, path)
}

export interface InputParts {
  image(block: ImageBlock): NativeImage
  /** The text that stands for a file, see `fileText`. */
  file(block: FileBlock): string
  /** Resolve a leading `/token` against the native catalog. */
  command(token: string): Promise<NativeCommand | undefined>
}

/**
 * Join pending messages into one native input; a leading `/token` of the first text may pick a native command.
 * A message's files follow its text, wherever the composer put them: the person's words lead, and a command
 * typed with a file is still a command.
 */
export async function composeInput(
  id: string,
  inputs: readonly PendingInput[],
  parts: InputParts,
): Promise<NativeInput> {
  const texts: string[] = []
  const images: NativeImage[] = []
  for (const input of inputs) {
    const chunks: string[] = []
    const files: string[] = []
    for (const block of input.content) {
      if (block.type === 'text') chunks.push(block.text)
      else if (block.type === 'image') images.push(parts.image(block))
      else if (block.type === 'file') files.push(parts.file(block))
    }
    const joined = chunks.join('')
    if (joined) texts.push(joined)
    texts.push(...files)
  }
  let body = texts.join('\n\n')
  let command: NativeCommand | undefined
  const match = /^\/(\S+)(?:[ \t]+|\n|$)([\s\S]*)$/.exec(body)
  if (match) {
    command = await parts.command(match[1]!)
    // What follows the command may start on a later line (its files do).
    if (command) body = match[2]!.replace(/^\n+/, '')
  }
  return { id, text: body, images, ...(command ? { command } : {}) }
}
