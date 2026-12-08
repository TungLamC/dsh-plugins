/**
 * Transcript: the one writer of dsh session events, and of the live assistant
 * frames, for a session a NativeAgent drives. dsh's event vocabulary appears
 * only in this Module; NativeAgent speaks in turns, steps, calls and tools.
 *
 * One dsh turn as it is written:
 *
 *   turn/start
 *   [agent/inbox/spliced (claim)]  step/start  [system/message]  user/message…   the input that opens the turn
 *   one dsh step per native main-loop call:
 *     [agent/inbox/spliced (claim)]  step/start  [user/message…]   steers taken at this boundary
 *     request/header?  [assistant/attempt]  request/context?  assistant/message  tool/call…  tool/result…  step/end
 *   turn/end
 *
 * Invariants:
 * - A step holds one native call, and its usage is that call's usage. The
 *   opening step takes the turn's first call; each later call opens its own step.
 * - A call that breaks off before `call-end` and is followed by another call
 *   is recorded as a failed `assistant/attempt` of the same step.
 * - Every tool call in a step's assistant message gets its `tool/result`
 *   before `step/end`. Native tools still open when the next call starts or
 *   the turn ends are settled as `unknown` (`interrupted` on a stop), and a
 *   later outcome for them is dropped.
 * - The harness's task list becomes one call of dsh's todo tool, which writes
 *   its own `tool/call`, `tool/result` and `todo/write`.
 * - A `request/header` names the hidden provider and native model before a
 *   call or a retry when they changed: dsh's log format ties every retry to
 *   the open header's provider, and a log that breaks it no longer loads.
 * - The first step of a session with an empty surface reserves the system head
 *   (an empty `system/message`) the way dsh's loop does, so the session can be
 *   continued on dsh's loop later.
 * - Callers serialize writes and never write from inside a `session/event` listener.
 */
import { randomUUID } from 'node:crypto'
import type { AssistantStreamFrame, ModelSelection } from '@deepseek-ai/dsh-agent'
import {
  AssistantStreamAccumulator,
  BlockAssembler,
  createAssistantMessage,
  createMessage,
  createToolResultMessage,
  ToolCallId,
  type AssistantStreamRecord,
  type ContentBlock,
  type LlmAttemptId,
  type StreamChunk,
  type TokenUsage,
  type ToolCallBlock,
} from '@deepseek-ai/dsh-llm'
import type { Session, SessionEventMap, SessionSeq, TurnEndReason, UserMessage } from '@deepseek-ai/dsh-session'
import { ACTIVITY_TOOL, outcomeText, type ActivityArgs, type ActivityOutcome } from '../../shared/activity.ts'
import { RetryCard } from '../bridge/retry.ts'
import { callIdOf, StepWriter, TODO_TOOL, todoArgs } from '../bridge/steps.ts'
import type { NativeRetry, NativeTodo } from '../harness/types.ts'

export type InboxSplice = SessionEventMap['agent/inbox/spliced']

export interface TranscriptDeps {
  readonly session: Session
  /** The hidden provider route the session's messages are attributed to. */
  readonly provider: string
  /** The native model the session runs now. */
  model(): string
  /** Publish one live assistant frame (`agent/assistant-stream`). */
  frame(frame: AssistantStreamFrame): void
  /** Run dsh's todo tool for one call at this position; it writes its own events. */
  todo(block: ToolCallBlock, position: { turn: number; step: number }): Promise<void>
  log(message: string): void
}

export class Transcript {
  private lastTurn: number
  private attempts = 0
  private revision = 0
  private readonly deps: TranscriptDeps
  constructor(deps: TranscriptDeps, lastTurn: number) {
    this.deps = deps
    this.lastTurn = lastTurn
  }

  /** Record one normalized inbox change. */
  inbox(splice: InboxSplice): InboxSplice {
    return this.deps.session.append('agent/inbox/spliced', splice).data
  }

  /** Record the model future steps run on. */
  modelSelected(selection: ModelSelection): void {
    this.deps.session.append('model/selection', selection)
  }

  /** Open the next dsh turn. */
  openTurn(): TurnWriter {
    const turn = ++this.lastTurn
    this.deps.session.append('turn/start', { turn })
    return new TurnWriter(this.deps, turn, () => this.nextAttempt(), () => ++this.revision)
  }

  private nextAttempt(): LlmAttemptId {
    return `${this.deps.session.id}:native:${++this.attempts}` as LlmAttemptId
  }
}

/** One native main-loop call, streamed live and committed as one assistant event. */
class LiveCall {
  readonly chunks = new StepWriter()
  private readonly accumulator = new AssistantStreamAccumulator()
  private readonly assembler = new BlockAssembler()
  private index = 0
  private readonly attemptId: LlmAttemptId
  private readonly revision: () => number
  private readonly emit: (frame: AssistantStreamFrame) => void

  constructor(attemptId: LlmAttemptId, revision: () => number, emit: (frame: AssistantStreamFrame) => void, turn: number, step: number) {
    this.attemptId = attemptId
    this.revision = revision
    this.emit = emit
    emit({ type: 'start', attemptId, revision: revision(), turn, step })
  }

  push(chunks: Iterable<StreamChunk>): void {
    for (const chunk of chunks) {
      const timed = this.accumulator.push({ time: Date.now(), chunk })
      this.assembler.push(timed.chunk)
      this.emit({ type: 'chunk', attemptId: this.attemptId, revision: this.revision(), index: this.index++, time: timed.time, chunk: timed.chunk })
    }
  }

  /** Commit the durable event, then publish the frame that ends the attempt. */
  settle(eventType: 'assistant/message' | 'assistant/attempt', append: () => SessionSeq): SessionSeq {
    let seq: SessionSeq
    try {
      seq = append()
    } catch (error) {
      this.emit({ type: 'end', attemptId: this.attemptId, revision: this.revision(), index: this.index, outcome: { kind: 'abandoned' } })
      throw error
    }
    this.emit({ type: 'end', attemptId: this.attemptId, revision: this.revision(), index: this.index, outcome: { kind: 'committed', eventType, seq } })
    return seq
  }

  get stream(): AssistantStreamRecord[] {
    return [...this.accumulator.snapshot()] as AssistantStreamRecord[]
  }
  blocks(): ContentBlock[] {
    return this.assembler.blocks()
  }
  interruptedBlocks(): ContentBlock[] {
    return this.assembler.interruptedBlocks()
  }
  get usage(): TokenUsage | undefined {
    return this.assembler.usage
  }
}

interface ToolSlot {
  readonly callId: ToolCallId
  readonly arguments: string
  /** Native tool id; absent for dsh's todo tool. */
  readonly native?: string
  readonly todo?: true
  /** Seq of the written `tool/call`; the todo tool writes its own. */
  callSeq?: SessionSeq
  /** Outcome that arrived before the call ended. */
  outcome?: ActivityOutcome
  output?: string
  done: boolean
}

interface StepState {
  readonly step: number
  readonly retries: RetryCard
  call?: LiveCall
  /** A call of this step has been committed. */
  called: boolean
  tools: ToolSlot[]
}

export type Settle = 'unknown' | 'interrupted'

export class TurnWriter {
  readonly turn: number
  private steps = 0
  private current?: StepState
  private notices: string[] = []
  /** The turn's last assistant message: its seq and its dsh id. */
  private final?: { seq: SessionSeq; message: string }
  private ended = false
  private readonly deps: TranscriptDeps
  private readonly attemptId: () => LlmAttemptId
  private readonly revision: () => number

  constructor(deps: TranscriptDeps, turn: number, attemptId: () => LlmAttemptId, revision: () => number) {
    this.deps = deps
    this.turn = turn
    this.attemptId = attemptId
    this.revision = revision
  }

  get closed(): boolean {
    return this.ended
  }

  /** The step output goes to now, if one is open. */
  get step(): number {
    return this.current?.step ?? this.steps
  }

  /** Messages that enter the turn before any call: into the open step that has no call yet, else a new step. */
  input(messages: readonly UserMessage[]): void {
    if (!messages.length) return
    if (!this.current || this.current.call || this.current.called) this.openStep()
    this.users(messages)
  }

  /**
   * A native main-loop call begins. `claim` takes the input that enters at this
   * boundary (steers the harness has absorbed); it runs after the previous step
   * has ended and before the new one starts, as dsh's loop orders a claim.
   */
  callStart(claim: () => readonly UserMessage[] = () => []): void {
    let step = this.current
    step?.retries.answered()
    if (step?.call) {
      // The previous call broke off without ending: a failed attempt of this step.
      this.attempt(step, step.call)
      step.tools = step.tools.filter((slot) => slot.callSeq !== undefined)
    } else if (!step || step.called) {
      if (step) this.endStep('unknown')
      const claimed = claim()
      step = this.openStep()
      this.users(claimed)
    } else this.users(claim())
    this.header()
    step.call = new LiveCall(this.attemptId(), this.revision, (frame) => this.deps.frame(frame), this.turn, step.step)
    for (const text of this.notices.splice(0)) this.noticeInto(step.call, text)
  }

  delta(block: 'text' | 'reasoning', key: string, text: string): void {
    const call = this.call()
    call.push(call.chunks.text(key, block, text))
  }

  toolStart(args: ActivityArgs): void {
    const call = this.call()
    const step = this.current!
    if (step.tools.some((slot) => slot.native === args.tool)) return
    const callId = ToolCallId(callIdOf(args.tool))
    const json = JSON.stringify(args)
    call.push(call.chunks.tool(callId, json))
    step.tools.push({ callId, arguments: json, native: args.tool, done: false })
  }

  /** The harness's whole task list after a change; shown through dsh's todo tool. */
  todos(id: string, todos: readonly NativeTodo[]): void {
    const call = this.call()
    const callId = ToolCallId(callIdOf(id))
    const json = todoArgs(todos)
    call.push(call.chunks.tool(callId, json, TODO_TOOL))
    this.current!.tools.push({ callId, arguments: json, todo: true, done: false })
  }

  toolProgress(tool: string, output: string | undefined): void {
    const slot = this.slot(tool)
    if (slot && output !== undefined) slot.output = output
  }

  toolEnd(tool: string, outcome: ActivityOutcome): void {
    const slot = this.slot(tool)
    if (!slot) return
    if (slot.callSeq === undefined) {
      slot.outcome = outcome
      return
    }
    this.result(slot, outcome)
    this.endIfSettled()
  }

  /** The call ended: commit its assistant message, write its tools, and end the step once they all have results. */
  async callEnd(usage?: TokenUsage, contextWindow?: number): Promise<void> {
    const step = this.current
    const call = step?.call
    if (!step || !call) return
    if (contextWindow) this.context(contextWindow)
    if (usage) call.chunks.usage = usage
    call.push(call.chunks.finish())
    this.commit(step, call, false)
    await this.writeTools(step, true)
    this.endIfSettled()
  }

  notice(text: string): void {
    const call = this.current?.call
    if (call) this.noticeInto(call, text)
    else this.notices.push(text)
  }

  retry(retry: NativeRetry): void {
    const step = this.current ?? this.openStep()
    this.header()
    step.retries.scheduled(retry)
  }

  /** Settle what is still open and write `turn/end`. Returns the turn's last assistant message, by seq and dsh id. */
  async close(reason: TurnEndReason): Promise<{ final?: { seq: SessionSeq; message: string } }> {
    if (this.ended) return {}
    const settle: Settle = reason.kind === 'aborted' ? 'interrupted' : 'unknown'
    const step = this.current
    if (step?.call) {
      if (reason.kind === 'aborted') {
        this.commit(step, step.call, true)
        await this.writeTools(step, false)
      } else if (reason.kind === 'error') this.attempt(step, step.call)
      else {
        step.call.push(step.call.chunks.finish())
        this.commit(step, step.call, false)
        await this.writeTools(step, true)
      }
    }
    if (this.notices.length) {
      // Notices no call carried, such as one a failed open left: they get a step of their own.
      if (this.current?.called) this.endStep(settle)
      this.callStart()
      await this.callEnd()
    }
    this.endStep(settle)
    this.ended = true
    this.deps.session.append('turn/end', { turn: this.turn, reason })
    return this.final === undefined ? {} : { final: this.final }
  }

  private openStep(): StepState {
    const step = ++this.steps
    this.deps.session.append('step/start', { turn: this.turn, step })
    if (this.deps.session.surface.nodes.length === 0) {
      // dsh's loop reserves the first surface node for system instructions, even
      // empty ones, and later system messages need that head: without it a session
      // continued on dsh's loop no longer loads.
      const message = createMessage({ role: 'system', content: [], source: { kind: 'system-prompt', sections: [] } })
      this.deps.session.append('system/message', { turn: this.turn, step, message }, { surfaceOp: 'append' })
    }
    const state: StepState = {
      step,
      called: false,
      tools: [],
      retries: new RetryCard({ session: this.deps.session }, this.deps.provider, () => (this.current === state ? { turn: this.turn, step } : undefined), this.deps.log),
    }
    this.current = state
    return state
  }

  private users(messages: readonly UserMessage[]): void {
    for (const message of messages) this.deps.session.append('user/message', message, { surfaceOp: 'append' })
  }

  /** The open call, opening one when native output arrives outside a call. */
  private call(): LiveCall {
    if (!this.current?.call) this.callStart()
    return this.current!.call!
  }

  private noticeInto(call: LiveCall, text: string): void {
    call.push(call.chunks.text(`notice:${randomUUID()}`, 'text', `${text}\n\n`))
  }

  private slot(tool: string): ToolSlot | undefined {
    return this.current?.tools.find((slot) => slot.native === tool && !slot.done)
  }

  /** Record the route this session's calls run on when it changed, as dsh's loop does before a request. */
  private header(): void {
    const model = this.deps.model()
    const current = this.deps.session.requestHeader()
    if (current?.config.provider === this.deps.provider && current.config.model === model) return
    this.deps.session.append('request/header', {
      header: { config: { provider: this.deps.provider, model } },
      reason: current === undefined ? 'initial' : 'change',
    })
  }

  private context(contextWindow: number): void {
    const model = this.deps.model()
    const previous = this.deps.session.requestContext()
    if (previous?.provider === this.deps.provider && previous.model === model && previous.contextWindow === contextWindow) return
    this.deps.session.append('request/context', { provider: this.deps.provider, model, contextWindow })
  }

  private commit(step: StepState, call: LiveCall, interrupted: boolean): void {
    step.call = undefined
    step.called = true
    const content = interrupted ? call.interruptedBlocks() : call.blocks()
    if (interrupted && !content.length) {
      this.attempt(step, call)
      step.tools = []
      return
    }
    const usage = call.usage
    const message = createAssistantMessage({ content, source: { provider: this.deps.provider, model: this.deps.model() } })
    const seq = call.settle('assistant/message', () =>
      this.deps.session.append(
        'assistant/message',
        {
          turn: this.turn,
          step: step.step,
          message,
          stream: call.stream,
          ...(usage ? { usage } : {}),
          ...(interrupted ? { interrupted: true as const } : {}),
        },
        { surfaceOp: 'append' },
      ).seq,
    )
    this.final = { seq, message: message.id }
    // Only tool calls the committed message holds may get results.
    const held = new Set(content.flatMap((block) => (block.type === 'tool-call' ? [block.id] : [])))
    step.tools = step.tools.filter((slot) => held.has(slot.callId))
  }

  private attempt(step: StepState, call: LiveCall): void {
    step.call = undefined
    call.settle('assistant/attempt', () => this.deps.session.append('assistant/attempt', { turn: this.turn, step: step.step, stream: call.stream }).seq)
  }

  /** Write `tool/call` for the step's committed native tools, and run the todo tool when `todo`. */
  private async writeTools(step: StepState, todo: boolean): Promise<void> {
    for (const slot of step.tools) {
      if (slot.done || slot.callSeq !== undefined) continue
      if (slot.todo && !todo) {
        // Stopped before dsh's todo tool ran: the advertised call still gets its call and result.
        slot.callSeq = this.writeCall(step, slot, TODO_TOOL)
        this.result(slot, { status: 'interrupted' })
        continue
      }
      if (slot.todo) {
        slot.done = true
        const block: ToolCallBlock = { type: 'tool-call', id: slot.callId, name: TODO_TOOL, arguments: slot.arguments }
        await this.deps.todo(block, { turn: this.turn, step: step.step }).catch((error: unknown) => this.deps.log(`todo list: ${String(error)}`))
        continue
      }
      slot.callSeq = this.writeCall(step, slot, ACTIVITY_TOOL)
      if (slot.outcome) this.result(slot, slot.outcome)
    }
  }

  private writeCall(step: StepState, slot: ToolSlot, name: string): SessionSeq {
    return this.deps.session.append('tool/call', { turn: this.turn, step: step.step, callId: slot.callId, name, arguments: slot.arguments }).seq
  }

  private result(slot: ToolSlot, outcome: ActivityOutcome): void {
    const step = this.current!
    slot.done = true
    this.deps.session.append(
      'tool/result',
      {
        turn: this.turn,
        step: step.step,
        message: createToolResultMessage({ callId: slot.callId, content: [{ type: 'text', text: outcomeText(outcome) }], isError: false }),
        meta: JSON.parse(JSON.stringify(outcome)) as never,
      },
      { surfaceOp: 'append', sourceEventSeqs: [slot.callSeq!] },
    )
  }

  private endIfSettled(): void {
    const step = this.current
    if (step?.called && !step.call && step.tools.every((slot) => slot.done)) this.endStep('unknown')
  }

  private endStep(settle: Settle): void {
    const step = this.current
    if (!step) return
    if (step.call) this.attempt(step, step.call)
    for (const slot of step.tools) {
      if (slot.done || slot.callSeq === undefined) continue
      this.result(slot, { status: settle, ...(slot.output !== undefined ? { output: slot.output } : {}) })
    }
    step.retries.close()
    this.current = undefined
    this.deps.session.append('step/end', { turn: this.turn, step: step.step })
  }
}
