/** How long a card waits for a pick. */
export const OFFER_MS = 5 * 60_000;
const QUESTION = 'pick';
export class Offers {
    open = new Map();
    deps;
    constructor(deps) {
        this.deps = deps;
    }
    /** Show `choices` in the agent's session; returns at once. */
    offer(agent, choices) {
        const { deps } = this;
        this.open.get(agent.id)?.abort();
        const own = new AbortController();
        this.open.set(agent.id, own);
        const signal = AbortSignal.any([own.signal, deps.signal, AbortSignal.timeout(deps.timeoutMs ?? OFFER_MS)]);
        void (async () => {
            try {
                const answer = await deps.questions.ask({
                    agent,
                    signal,
                    questions: [{ id: QUESTION, header: choices.header, question: choices.question, options: choices.options }],
                });
                const label = answer.answers.find((item) => item.id === QUESTION)?.selected[0];
                const argument = label === undefined ? undefined : choices.argument(label);
                // Skipped, or answered in free text: nothing was picked.
                if (argument === undefined || signal.aborted || !deps.live(agent))
                    return;
                await deps.run(agent, argument);
            }
            catch (error) {
                // Withdrawn, closed by the person, or no client there to show it: the reply already listed the choices.
                const code = error?.code;
                if (signal.aborted || code === 'ASK_CANCELLED' || code === 'ASK_ABORTED' || code === 'NO_PROVIDER')
                    return;
                deps.log(`choices card: ${error instanceof Error ? error.message : String(error)}`);
            }
            finally {
                if (this.open.get(agent.id) === own)
                    this.open.delete(agent.id);
            }
        })();
    }
}
