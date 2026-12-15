/**
 * A native harness retrying a model request, shown as dsh's own retry card:
 * the `llm/retry` and `llm/retry-started` events dsh-llm-retry records for
 * dsh's providers (dsh 0.2.2-rc.5 and later), which dsh's chat view draws as
 * one card per retry chain, updated in place, with a countdown and the failure.
 * A retry still waiting when its step closes is shown as cancelled.
 *
 * dsh's log format allows one retry chain per step and provider, numbered
 * from 1 without gaps, so every retry of one card's step continues the same
 * chain, even after a response came back in between.
 */
import { randomUUID } from 'node:crypto';
/** Keeps these events apart from dsh-llm-retry's own count for the same provider. */
export const RETRY_POLICY_KEY = 'native-harness';
export class RetryCard {
    chain;
    attempts = 0;
    waiting;
    agent;
    provider;
    position;
    log;
    constructor(agent, provider, position, log) {
        this.agent = agent;
        this.provider = provider;
        this.position = position;
        this.log = log;
    }
    /** The native harness waits `retry.delayMs`, then tries again. */
    scheduled(retry) {
        const at = this.position();
        if (!at)
            return;
        // A further retry means the previous attempt was made and failed.
        this.started();
        const retryId = (this.chain ??= randomUUID());
        const attempt = ++this.attempts;
        const failure = { code: retry.code, message: retry.reason, ...(retry.status !== undefined ? { status: retry.status } : {}) };
        const appended = this.append(() => this.agent.session.append('llm/retry', {
            retryId,
            turn: at.turn,
            step: at.step,
            provider: this.provider,
            mode: 'normal',
            policyKey: RETRY_POLICY_KEY,
            retry: attempt,
            maxRetries: Math.max(retry.maxRetries, attempt),
            delayMs: retry.delayMs,
            failure,
        }));
        if (!appended)
            return;
        const timer = setTimeout(() => this.started(), retry.delayMs);
        timer.unref?.();
        this.waiting = { ...at, retry: attempt, timer };
    }
    /** A response came back: the waiting attempt was made. A later failure in this step continues the chain. */
    answered() {
        this.started();
    }
    /** The step is over. A retry still waiting stays scheduled, which dsh shows as cancelled. */
    close() {
        if (this.waiting)
            clearTimeout(this.waiting.timer);
        this.waiting = undefined;
        this.chain = undefined;
    }
    started() {
        const waiting = this.waiting;
        const retryId = this.chain;
        if (!waiting || !retryId)
            return;
        clearTimeout(waiting.timer);
        this.waiting = undefined;
        this.append(() => this.agent.session.append('llm/retry-started', { retryId, turn: waiting.turn, step: waiting.step, retry: waiting.retry }));
    }
    /** The card is a display aid: a session that refuses the event must not fail the step. */
    append(write) {
        try {
            write();
            return true;
        }
        catch (error) {
            this.log(`retry card: ${error instanceof Error ? error.message : String(error)}`);
            return false;
        }
    }
}
