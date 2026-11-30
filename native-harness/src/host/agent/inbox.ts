/**
 * The pending input of a session a NativeAgent drives: two lists in memory,
 * each change recorded as one `agent/inbox/spliced` through the Transcript.
 *
 * The records follow dsh's loop, so the loop's `inbox` projection and the
 * chat view fold them the same way: a removal without an outcome is a claim
 * into a turn, a `canceled` removal discards. Claims are written before the
 * `user/message` of what they took.
 */
import type { AgentEventDispatch, Inbox, InboxTarget } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import type { InboxSplice } from './transcript.ts'

export interface InboxQueues {
  'next-turn': readonly UserMessage[]
  'next-step': readonly UserMessage[]
}

export class NativeInbox implements Inbox {
  private queues: InboxQueues
  private readonly record: (splice: InboxSplice) => InboxSplice
  private readonly dispatch: AgentEventDispatch

  /**
   * @param record - durably records one normalized splice and returns what was logged.
   * @param dispatch - agent-scoped notifications for inbox changes.
   * @param initial - the lists a resumed session left pending.
   */
  constructor(record: (splice: InboxSplice) => InboxSplice, dispatch: AgentEventDispatch, initial?: Partial<InboxQueues>) {
    this.record = record
    this.dispatch = dispatch
    this.queues = { 'next-turn': [...(initial?.['next-turn'] ?? [])], 'next-step': [...(initial?.['next-step'] ?? [])] }
  }

  get nextTurn(): readonly UserMessage[] {
    return this.queues['next-turn']
  }

  get nextStep(): readonly UserMessage[] {
    return this.queues['next-step']
  }

  get hasPending(): boolean {
    return this.queues['next-turn'].length > 0 || this.queues['next-step'].length > 0
  }

  clear(): void {
    this.splice('next-step', 0, this.nextStep.length, [])
    this.splice('next-turn', 0, this.nextTurn.length, [])
  }

  append(target: InboxTarget, message: UserMessage): void {
    this.splice(target, this.queues[target].length, 0, [message])
  }

  prepend(target: InboxTarget, message: UserMessage): void {
    this.splice(target, 0, 0, [message])
  }

  replace(messageId: MessageId, newMessage: UserMessage): boolean {
    const at = this.locate(messageId)
    if (!at) return false
    this.splice(at.target, at.index, 1, [newMessage])
    return true
  }

  remove(messageId: MessageId): boolean {
    const at = this.locate(messageId)
    if (!at) return false
    this.splice(at.target, at.index, 1, [])
    return true
  }

  splice(target: InboxTarget, start: number, deleteCount: number, inserted: UserMessage[]): UserMessage[] {
    return this.mutate(target, start, deleteCount, inserted, true)
  }

  /**
   * Claim messages into `turn`: the next-step messages `pick` accepts, then
   * the head of next-turn when `turnHead`. Each contiguous run is one claim.
   */
  claim(turn: number, pick: (message: UserMessage) => boolean, turnHead: boolean): UserMessage[] {
    const claimed = this.take('next-step', pick)
    if (turnHead && this.nextTurn.length) claimed.push(...this.mutate('next-turn', 0, 1, [], false))
    for (const message of claimed) this.dispatch.emit('agent/inbox/claimed', { message, turn })
    return claimed
  }

  /** Claim the pending messages with these ids into `turn`, from either list, in list order. */
  claimIds(turn: number, ids: readonly string[]): UserMessage[] {
    if (!ids.length) return []
    const wanted = new Set(ids)
    const pick = (message: UserMessage) => wanted.has(message.id)
    const claimed = [...this.take('next-step', pick), ...this.take('next-turn', pick)]
    for (const message of claimed) this.dispatch.emit('agent/inbox/claimed', { message, turn })
    return claimed
  }

  /** Put messages a failed turn claimed before its first step back at the head of next-turn. */
  restore(messages: readonly UserMessage[]): void {
    const pending = new Set([...this.nextTurn, ...this.nextStep].map((message) => message.id))
    const back = messages.filter((message) => !pending.has(message.id))
    if (back.length) this.splice('next-turn', 0, 0, back)
  }

  private take(target: InboxTarget, pick: (message: UserMessage) => boolean): UserMessage[] {
    const taken: UserMessage[] = []
    let index = 0
    while (index < this.queues[target].length) {
      if (!pick(this.queues[target][index]!)) {
        index++
        continue
      }
      let end = index
      while (end < this.queues[target].length && pick(this.queues[target][end]!)) end++
      taken.push(...this.mutate(target, index, end - index, [], false))
    }
    return taken
  }

  private locate(messageId: MessageId): { target: InboxTarget; index: number } | undefined {
    for (const target of ['next-turn', 'next-step'] as const) {
      const index = this.queues[target].findIndex((message) => message.id === messageId)
      if (index >= 0) return { target, index }
    }
    return undefined
  }

  /** Normalize like Array.prototype.splice, record it, then publish the live notifications. */
  private mutate(target: InboxTarget, start: number, deleteCount: number, inserted: UserMessage[], discard: boolean): UserMessage[] {
    const list = this.queues[target]
    const offset = Number.isNaN(Math.trunc(start)) ? 0 : Math.trunc(start)
    const at = offset < 0 ? Math.max(list.length + offset, 0) : Math.min(offset, list.length)
    const count = Math.min(Math.max(Number.isNaN(Math.trunc(deleteCount)) ? 0 : Math.trunc(deleteCount), 0), list.length - at)
    if (count === 0 && inserted.length === 0) return []
    const other = this.queues[target === 'next-turn' ? 'next-step' : 'next-turn']
    const kept = [...list.slice(0, at), ...list.slice(at + count)]
    const ids = new Set<string>()
    for (const message of [...kept, ...other, ...inserted]) {
      if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`)
      ids.add(message.id)
    }
    const logged = this.record({
      target,
      start: at,
      ...(count ? { removedCount: count } : {}),
      inserted,
      ...(discard && count ? { outcome: 'canceled' as const } : {}),
    })
    const next = list.slice()
    const removed = next.splice(at, count, ...logged.inserted)
    this.queues = { ...this.queues, [target]: next }
    if (discard) for (const message of removed) this.dispatch.emit('agent/inbox/discarded', { message })
    for (const message of logged.inserted) this.dispatch.emit('agent/inbox/inserted', { message })
    return removed
  }
}

/**
 * Pending input a stored log leaves, folded like dsh's loop folds its `inbox`
 * projection: the two lists, and the claim of a turn that ended `interrupted`
 * (a crash closer) before its first step, which resuming gives back.
 */
export function pendingInbox(events: readonly { type: string; data: unknown }[]): InboxQueues & { interrupted: UserMessage[] } {
  const queues: Record<'next-turn' | 'next-step', UserMessage[]> = { 'next-turn': [], 'next-step': [] }
  let claimed: UserMessage[] = []
  let interrupted: UserMessage[] = []
  for (const event of events) {
    if (event.type === 'agent/inbox/spliced') {
      const splice = event.data as InboxSplice
      const removed = queues[splice.target].splice(splice.start, splice.removedCount ?? 0, ...splice.inserted)
      if (!removed.length) continue
      if (splice.outcome !== 'canceled') claimed = [...claimed, ...removed]
      else {
        const gone = new Set(removed.map((message) => message.id))
        for (const message of splice.inserted) gone.delete(message.id)
        claimed = claimed.filter((message) => !gone.has(message.id))
        interrupted = interrupted.filter((message) => !gone.has(message.id))
      }
    } else if (event.type === 'step/start') claimed = []
    else if (event.type === 'turn/end') {
      const reason = (event.data as { reason: { kind: string } }).reason
      interrupted = reason.kind === 'interrupted' ? claimed : []
      claimed = []
    } else if (event.type === 'session/end-seed' && (event.data as { inherited?: true }).inherited) {
      // A fork inherits its parent's queue, never a claim the parent's turn left unopened.
      claimed = []
      interrupted = []
    }
  }
  return { ...queues, interrupted }
}
