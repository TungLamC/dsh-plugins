/**
 * The choices of a `/native` line as dsh's question card, for clients where typing an id is
 * the hard part. A card is asked in the background and never holds up the command's reply.
 * A session has one at a time: a newer card withdraws the one before it, and a card nobody
 * answers is withdrawn after a while.
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserQuestionService } from '@deepseek-ai/dsh-user-questions'
import type { Choices } from './native-command.ts'

/** How long a card waits for a pick. */
export const OFFER_MS = 5 * 60_000

const QUESTION = 'pick'

export interface OfferDeps {
  questions: Pick<UserQuestionService, 'ask'>
  /** Whether this is still the session's live agent. */
  live(agent: Agent): boolean
  /** Run `/native <argument>` for a pick. */
  run(agent: Agent, argument: string): Promise<void>
  /** Ends every card with the plugin. */
  signal: AbortSignal
  log(message: string): void
  timeoutMs?: number
}

export class Offers {
  private readonly open = new Map<string, AbortController>()
  private readonly deps: OfferDeps
  constructor(deps: OfferDeps) {
    this.deps = deps
  }

  /** Show `choices` in the agent's session; returns at once. */
  offer(agent: Agent, choices: Choices): void {
    const { deps } = this
    this.open.get(agent.id)?.abort()
    const own = new AbortController()
    this.open.set(agent.id, own)
    const signal = AbortSignal.any([own.signal, deps.signal, AbortSignal.timeout(deps.timeoutMs ?? OFFER_MS)])
    void (async () => {
      try {
        const answer = await deps.questions.ask({
          agent,
          signal,
          questions: [{ id: QUESTION, header: choices.header, question: choices.question, options: choices.options }],
        })
        const label = answer.answers.find((item) => item.id === QUESTION)?.selected[0]
        const argument = label === undefined ? undefined : choices.argument(label)
        // Skipped, or answered in free text: nothing was picked.
        if (argument === undefined || signal.aborted || !deps.live(agent)) return
        await deps.run(agent, argument)
      } catch (error) {
        // Withdrawn, closed by the person, or no client there to show it: the reply already listed the choices.
        const code = (error as { code?: unknown } | null)?.code
        if (signal.aborted || code === 'ASK_CANCELLED' || code === 'ASK_ABORTED' || code === 'NO_PROVIDER') return
        deps.log(`choices card: ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        if (this.open.get(agent.id) === own) this.open.delete(agent.id)
      }
    })()
  }
}
