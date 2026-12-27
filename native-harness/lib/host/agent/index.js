import { agentEvents, } from '@deepseek-ai/dsh-agent';
import { errorChain } from '@deepseek-ai/dsh-llm';
import { createScope } from '@deepseek-ai/dsh-scope';
import { HARNESS_NAMES, PROVIDERS } from "../../shared/types.js";
import { composeInput, isForwardable, isScheduled, scheduledPrompt } from "../bridge/input.js";
import { leadingNative, namesValue, nativeArgument } from "../native-command.js";
import { Deferred } from "../harness/channel.js";
import { NativeInbox } from "./inbox.js";
import { Transcript } from "./transcript.js";
const NOT_STARTED = 'the scheduled task was not started / 定时任务没有开始';
const NOT_UNWRAPPED = 'The /native lines in this scheduled message were not run: it is not one reminder this version can read / 这条定时消息里的 /native 行没有执行：它不是这个版本读得懂的单个提醒';
/** Copy the fields `turn/end` records from the cause `cancel` aborted with. */
function causeOf(signal) {
    const cause = signal.reason;
    return cause.kind === 'hook' ? { kind: 'hook', reason: cause.reason } : { kind: cause.kind };
}
export class NativeAgent {
    id;
    options;
    session;
    scope;
    ctx;
    inbox;
    model;
    loopCtx;
    deps;
    dispatch;
    transcript;
    lifetime;
    provider;
    phase = { kind: 'idle' };
    activity = Promise.resolve();
    turn;
    native;
    opening;
    writes = Promise.resolve();
    idleTimer;
    modelId;
    effort;
    /** What each forwarded message's send came back with; `sending` while it is on its way. */
    forwarded = new Map();
    /** Inputs of turns stopped before their native turn started; that native turn is stopped too. */
    stoppedInputs = new Set();
    /** Notices that arrived with no turn open; the next turn shows them. */
    notices = [];
    /**
     * @param loopCtx - the factory's context: dispatch, registries, tools.
     * @param session - the announced session this agent drives.
     * @param lifetime - aborted when the agent's lifecycle ends; no new work starts after it.
     */
    constructor(loopCtx, session, options, deps, init, lifetime) {
        this.loopCtx = loopCtx;
        this.id = session.id;
        this.session = session;
        this.options = options;
        this.deps = deps;
        this.lifetime = lifetime;
        this.provider = PROVIDERS[deps.harness];
        if (init.model !== undefined)
            this.modelId = init.model;
        if (init.effort !== undefined)
            this.effort = init.effort;
        this.dispatch = agentEvents(loopCtx, this);
        this.scope = createScope(loopCtx, this);
        this.ctx = this.scope.ctx;
        this.transcript = new Transcript({
            session,
            provider: this.provider,
            model: () => this.modelId ?? deps.harness,
            frame: (frame) => this.dispatch.emit('agent/assistant-stream', { frame }),
            todo: (block, position) => this.runTodo(block, position),
            log: deps.log,
        }, init.lastTurn);
        this.inbox = new NativeInbox((splice) => this.transcript.inbox(splice), this.dispatch, init.inbox);
        this.model = {
            current: () => this.selection(),
            select: (selection) => this.selectModel(selection),
        };
    }
    get status() {
        return this.phase.kind === 'running' ? 'running' : 'idle';
    }
    /** The harness that runs this session. */
    get harness() {
        return this.deps.harness;
    }
    /** The session now runs on this native model: record it for dsh's model selection. */
    modelChanged(model, effort) {
        if (model === this.modelId && effort === this.effort)
            return;
        const selection = { provider: this.provider, model, ...(effort ? { reasoningEffort: effort } : {}) };
        this.transcript.modelSelected(selection);
        this.modelId = model;
        this.effort = effort;
    }
    /** Resolve once native events that arrived before this call are written. */
    async caughtUp() {
        await new Promise((resolve) => setImmediate(resolve));
        await this.writes;
    }
    send(message, target, wakeup) {
        const turn = this.turn;
        // Waking input cannot join a stopped activity; it starts the next turn.
        const afterStop = wakeup && this.phase.kind === 'running' && this.phase.stopped;
        const resolved = afterStop ? 'next-turn' : target;
        this.inbox.splice(resolved, Infinity, 0, [message]);
        // A `/native` line is not input for the running native turn, and a scheduled task may lead with such
        // lines: either stays pending and gets a turn of its own.
        const steerable = isForwardable(message.source) && nativeArgument(message) === undefined && !isScheduled(message.source);
        if (resolved === 'next-step' && wakeup && turn && !turn.abort.signal.aborted && steerable)
            void this.steerNow(turn, message);
        if (wakeup)
            this.wakeDriver(afterStop);
    }
    followup(message) {
        this.send(message, 'next-turn', true);
    }
    steer(message) {
        this.send(message, 'next-step', true);
    }
    inject(message) {
        this.send(message, 'next-step', false);
    }
    wake() {
        if (this.inbox.hasPending)
            this.wakeDriver(this.phase.kind === 'running' && this.phase.stopped);
    }
    cancel(cause, options = {}) {
        try {
            if (!options.keepInbox)
                this.inbox.clear();
        }
        finally {
            const phase = this.phase;
            if (phase.kind === 'maintenance') {
                if (!options.keepInbox)
                    phase.wakeRequested = false;
                phase.abort.abort(cause);
            }
            // A wake latched before the stop is void; waking input after it latches again.
            if (phase.kind === 'running') {
                phase.stopped = true;
                phase.wakeRequested = false;
            }
            const turn = this.turn;
            if (turn && !turn.abort.signal.aborted) {
                turn.kept = options.keepInbox === true;
                turn.abort.abort(cause);
                this.stopNativeTurn(turn);
            }
        }
    }
    runMaintenance(task) {
        if (this.phase.kind !== 'idle')
            throw new Error(`agent "${this.id}" already has active work`);
        const done = Promise.withResolvers();
        const phase = { kind: 'maintenance', abort: new AbortController(), wakeRequested: false };
        this.phase = phase;
        this.activity = done.promise;
        return (async () => {
            try {
                return await task(phase.abort.signal);
            }
            finally {
                this.phase = { kind: 'idle' };
                const disposed = phase.abort.signal.aborted && causeOf(phase.abort.signal).kind === 'disposed';
                if (!disposed && phase.wakeRequested && this.runnable())
                    this.wakeDriver();
                done.resolve();
            }
        })();
    }
    async whenIdle() {
        let activity;
        do
            await (activity = this.activity);
        while (activity !== this.activity);
    }
    /** Stop all work, wait for it, and close the native process. The factory unwinds the scope. */
    async dispose() {
        this.cancel({ kind: 'disposed' }, { keepInbox: true });
        await this.whenIdle();
        await this.closeNative();
    }
    // ---- model ----
    selection() {
        return { provider: this.provider, model: this.modelId ?? this.deps.harness, ...(this.effort ? { reasoningEffort: this.effort } : {}) };
    }
    selectModel(selection) {
        if (selection.provider !== this.provider) {
            this.deps.log(`${HARNESS_NAMES[this.deps.harness]} runs this session; ignored a pick of ${selection.provider}/${selection.model}`);
            return;
        }
        if (selection.model === this.modelId && selection.reasoningEffort === this.effort)
            return;
        this.deps.selectModel(this, { provider: this.provider, model: selection.model, ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}) });
    }
    // ---- activity ----
    setPhase(next) {
        const before = this.status;
        this.phase = next;
        if (this.status !== before)
            this.dispatch.emit('agent/status', { status: this.status });
    }
    /** Input worth a dsh turn: queued turns, or next-step input the harness has not been sent. */
    runnable() {
        return this.inbox.nextTurn.length > 0 || this.inbox.nextStep.some((message) => !this.forwarded.has(message.id));
    }
    /**
     * Start the driver, or latch the wake for when the current activity ends.
     * @param afterStop - the wake arrived after a stop, so the stopped driver goes on with it.
     */
    wakeDriver(afterStop = false) {
        if (this.lifetime.aborted)
            return;
        const phase = this.phase;
        if (phase.kind === 'idle') {
            this.start((running) => this.drive(running));
            return;
        }
        // A running driver takes queued input itself; the latch covers input that arrives as it finishes,
        // after a stop, or during maintenance.
        if (phase.kind === 'maintenance' || afterStop || !phase.stopped)
            phase.wakeRequested = true;
    }
    /** Run foreground work as the agent's activity, then go idle. */
    start(body) {
        clearTimeout(this.idleTimer);
        const done = Promise.withResolvers();
        const phase = { kind: 'running', stopped: false, wakeRequested: false };
        this.activity = done.promise;
        this.setPhase(phase);
        const settle = () => {
            if (this.phase === phase) {
                this.setPhase({ kind: 'idle' });
                // Input that arrived as the driver finished still runs.
                if (phase.wakeRequested && this.runnable())
                    this.wakeDriver();
                else
                    this.scheduleIdle();
            }
            done.resolve();
        };
        try {
            void this.loopCtx.agents
                .withInitiator(this, async () => {
                try {
                    await body(phase);
                }
                catch (error) {
                    this.deps.log(`driver: ${errorChain(error)}`);
                }
            })
                .finally(settle);
        }
        catch (error) {
            this.deps.log(`driver: ${errorChain(error)}`);
            settle();
        }
    }
    /** Run dsh turns while input is waiting. */
    async drive(phase) {
        while (!this.lifetime.aborted) {
            if (phase.stopped) {
                if (!phase.wakeRequested)
                    return;
                phase.stopped = false;
                phase.wakeRequested = false;
            }
            const turn = await this.write(() => this.openDshTurn());
            if (turn === null)
                return;
            if (turn === undefined) {
                await this.untilNoTurn();
                continue;
            }
            // This turn takes what is queued now.
            phase.wakeRequested = false;
            // A failed turn ends the activity, as in dsh's loop; input queued meanwhile wakes it again.
            if ((await this.dshTurn(turn)) === 'failed')
                return;
        }
    }
    async untilNoTurn() {
        while (this.turn)
            await this.turn.done.promise;
    }
    /** Open a dsh turn for waiting input: undefined while another turn is open, null when nothing waits. */
    openDshTurn() {
        if (this.turn)
            return undefined;
        if (!this.runnable())
            return null;
        const writer = this.transcript.openTurn();
        const turn = { writer, abort: new AbortController(), sent: new Deferred(), delivered: false, done: new Deferred() };
        this.turn = turn;
        this.showNotices(writer);
        return turn;
    }
    /** One turn dsh input opened: claim, pre-step, show, send, then wait for the native turn. */
    async dshTurn(turn) {
        const { writer } = turn;
        const { signal } = turn.abort;
        let claimed = [];
        let stepped = false;
        try {
            claimed = await this.write(() => this.inbox.claim(writer.turn, (message) => !this.forwarded.has(message.id), true));
            const decision = await this.dispatch.waterfall('agent/pre-step', { messages: claimed, turn: writer.turn, step: 1, signal, modelSelection: this.selection() }, () => Promise.resolve({ kind: 'enter', messages: claimed }));
            signal.throwIfAborted();
            if (decision.kind === 'reject')
                return (await this.finish(turn, { kind: 'blocked' }), 'done');
            if (!decision.messages.length)
                return (await this.finish(turn, { kind: 'completed' }), 'done');
            await this.write(() => writer.input(decision.messages));
            stepped = true;
            const fresh = decision.messages.filter((message) => isForwardable(message.source) && !this.forwarded.has(message.id));
            // Notices and context only: nothing for the harness to run.
            if (!fresh.length)
                return (await this.finish(turn, { kind: 'completed' }), 'done');
            const input = await this.ownInput(turn, fresh);
            // Only commands: their replies are the turn.
            if (!input.length)
                return (await this.finish(turn, { kind: 'completed' }), 'done');
            const live = await this.live(signal);
            await this.drained(live, signal);
            await this.deliver(live, turn, input, live.turnActive ? 'steer' : 'turn');
            turn.sent.resolve();
            await this.untilClosed(turn);
            return 'done';
        }
        catch (error) {
            if (signal.aborted) {
                // A stop that kept the inbox gives back what no step took, as dsh's loop does.
                if (!stepped && turn.kept)
                    this.inbox.restore(claimed);
                await this.write(() => this.closeTurn(turn, { kind: 'aborted', reason: causeOf(signal) }));
                return 'done';
            }
            if (!stepped)
                this.inbox.restore(claimed);
            await this.write(() => this.fail(turn, error));
            return 'failed';
        }
        finally {
            turn.sent.resolve();
        }
    }
    /**
     * Answer what the host itself answers among a turn's input and return what goes to the harness.
     * A message that is the `/native` command is answered and not sent. A reply is shown as a notice:
     * in the turn's first call, or as a call of its own when nothing else runs.
     */
    async ownInput(turn, messages) {
        const rest = [];
        for (const message of messages) {
            if (isScheduled(message.source)) {
                rest.push(...(await this.scheduledInput(turn, message)));
                continue;
            }
            const argument = nativeArgument(message);
            if (argument === undefined) {
                rest.push(message);
                continue;
            }
            const reply = await this.deps.control(this, argument).then((outcome) => outcome.text, (error) => `/native: ${errorChain(error)}`);
            turn.abort.signal.throwIfAborted();
            turn.writer.notice(reply);
        }
        return rest;
    }
    /**
     * What a scheduled task sends the harness: its instruction, after the `/native` lines the instruction
     * leads with have run and shown their replies. A task cannot send such a line in a turn before its
     * work, as a person would. A line that fails, or names no value to switch to, throws: the turn fails
     * and the task does not run on settings it did not ask for. A message that is not one reminder goes
     * as dsh wrote it.
     */
    async scheduledInput(turn, message) {
        const prompt = scheduledPrompt(message.content);
        if (prompt === undefined) {
            const text = message.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
            if (/\/native\b/i.test(text))
                turn.writer.notice(NOT_UNWRAPPED);
            return [message];
        }
        const { setup, rest } = leadingNative(prompt);
        for (const argument of setup) {
            const refused = (why) => new Error(`/native ${argument}: ${why} (${NOT_STARTED})`);
            if (!namesValue(argument))
                throw refused('a scheduled task names the value to switch to / 定时任务里要写明切换到哪个值');
            const outcome = await this.deps.control(this, argument).catch((error) => {
                throw refused(errorChain(error));
            });
            turn.abort.signal.throwIfAborted();
            if (outcome.kind === 'error')
                throw refused(outcome.text);
            turn.writer.notice(outcome.text);
        }
        return rest ? [{ id: message.id, content: [{ type: 'text', text: rest }] }] : [];
    }
    /** Send messages as one native input; the harness then owns them. */
    async deliver(live, turn, messages, mode) {
        const { signal } = turn.abort;
        for (const message of messages)
            this.forwarded.set(message.id, 'sending');
        try {
            const input = await composeInput(messages[0].id, messages.map((message) => ({ id: message.id, content: message.content })), { image: this.deps.image, file: this.deps.file, command: (token) => this.deps.command(this, token, signal) });
            // Stopped while the input was being prepared: nothing may reach the harness.
            signal.throwIfAborted();
            const receipt = await live.session.send(input, mode, signal);
            for (const message of messages)
                this.forwarded.set(message.id, receipt.disposition);
            if (mode === 'turn') {
                turn.delivered = true;
                turn.input = input.id;
            }
            // Stopped while the send was on its way: the harness has it, so stop what it starts.
            if (signal.aborted)
                this.stopNativeTurn(turn);
            return receipt;
        }
        catch (error) {
            for (const message of messages)
                if (this.forwarded.get(message.id) === 'sending')
                    this.forwarded.delete(message.id);
            throw error;
        }
    }
    /** A steer goes to the running native turn at once; its message is shown when the harness takes it. */
    async steerNow(turn, message) {
        const { signal } = turn.abort;
        try {
            await turn.sent.promise;
            signal.throwIfAborted();
            const live = await this.live(signal);
            await this.deliver(live, turn, [message], 'steer');
        }
        catch (error) {
            if (!signal.aborted)
                this.deps.log(`steer failed: ${errorChain(error)}`);
        }
    }
    /** Wait for a turn to close: by its native turn-end, or at once when it is stopped. */
    async untilClosed(turn) {
        const { signal } = turn.abort;
        if (!signal.aborted) {
            let onAbort;
            const stopped = new Promise((resolve) => {
                onAbort = resolve;
                signal.addEventListener('abort', onAbort, { once: true });
            });
            try {
                await Promise.race([turn.done.promise, stopped]);
            }
            finally {
                signal.removeEventListener('abort', onAbort);
            }
        }
        if (signal.aborted)
            await this.write(() => this.closeTurn(turn, { kind: 'aborted', reason: causeOf(signal) }));
    }
    async finish(turn, reason) {
        await this.write(() => this.closeTurn(turn, reason));
    }
    async fail(turn, error) {
        this.dispatch.emit('agent/error', { turn: turn.writer.turn, step: turn.writer.step, error });
        await this.closeTurn(turn, { kind: 'error', error: { message: errorChain(error), code: 'UNKNOWN' } });
    }
    /** Close a turn once; later closers of the same turn do nothing. */
    async closeTurn(turn, reason) {
        if (turn.writer.closed)
            return {};
        try {
            return await turn.writer.close(reason);
        }
        finally {
            if (this.turn === turn)
                this.turn = undefined;
            turn.sent.resolve();
            turn.done.resolve();
            this.pruneForwarded();
        }
    }
    /** Forget sends of messages no longer pending; only pending ones decide what is claimed or sent. */
    pruneForwarded() {
        const pending = new Set([...this.inbox.nextTurn, ...this.inbox.nextStep].map((message) => message.id));
        for (const [id, state] of this.forwarded)
            if (state !== 'sending' && !pending.has(id))
                this.forwarded.delete(id);
    }
    /** Notices show in the open turn, or in the next one. */
    notice(text) {
        if (this.turn)
            this.turn.writer.notice(text);
        else
            this.notices.push(text);
    }
    showNotices(writer) {
        for (const text of this.notices.splice(0))
            writer.notice(text);
    }
    // ---- native session ----
    /** The live native session, opening it on first use. */
    live(signal) {
        if (this.native && !this.native.closed)
            return Promise.resolve(this.native);
        this.opening ??= (async () => {
            try {
                await this.deps.prepare(this);
                const opened = await this.deps.open(this, signal);
                const live = { session: opened.native, turnActive: false, draining: false, closed: false, waiters: new Set() };
                this.native = live;
                if (opened.notice) {
                    const notice = opened.notice;
                    await this.write(() => this.notice(notice));
                }
                this.loopCtx.agents.withoutInitiator(() => void this.pump(live));
                return live;
            }
            finally {
                this.opening = undefined;
            }
        })();
        return this.opening;
    }
    /** Stop the native turn a stopped dsh turn shows, if one runs or will start. */
    stopNativeTurn(turn) {
        const live = this.native;
        if (!live || live.closed)
            return;
        if (live.turnActive)
            return this.stopNative(live);
        // Sent, but its native turn has not started: stop that turn when it does.
        if (turn.delivered && turn.native === undefined && turn.input !== undefined) {
            this.stoppedInputs.add(turn.input);
            this.interrupt(live);
        }
    }
    /** Interrupt the running native turn and drop the rest of its output. */
    stopNative(live) {
        live.draining = true;
        this.interrupt(live);
    }
    interrupt(live) {
        void live.session.interrupt().catch((error) => this.deps.log(`interrupt failed: ${errorChain(error)}`));
    }
    /** Resolve once a stopped native turn has ended. */
    async drained(live, signal) {
        while (live.draining && !live.closed) {
            signal.throwIfAborted();
            await new Promise((resolve) => {
                const done = () => {
                    signal.removeEventListener('abort', done);
                    live.waiters.delete(done);
                    resolve();
                };
                signal.addEventListener('abort', done, { once: true });
                live.waiters.add(done);
            });
        }
        signal.throwIfAborted();
    }
    settled(live) {
        for (const waiter of [...live.waiters])
            waiter();
    }
    async pump(live) {
        let failure;
        try {
            while (true) {
                const next = await live.session.events.next();
                if (next.done)
                    break;
                // One event dsh refused to record must not stop the rest of the session.
                await this.write(() => this.onEvent(live, next.value)).catch((error) => this.deps.log(`native event ${next.value.type}: ${errorChain(error)}`));
            }
        }
        catch (error) {
            failure = error instanceof Error ? error : new Error(String(error));
            this.deps.log(`native session failed: ${failure.message}`);
        }
        finally {
            await this.write(() => this.onClosed(live, failure));
        }
    }
    async onClosed(live, failure) {
        live.closed = true;
        live.turnActive = false;
        live.draining = false;
        if (this.native === live) {
            // It ended by itself: let the next open start a new one instead of reusing this one.
            this.native = undefined;
            void this.deps.close(this).catch((error) => this.deps.log(`close: ${errorChain(error)}`));
        }
        clearTimeout(this.idleTimer);
        this.settled(live);
        const turn = this.turn;
        if (turn && (turn.delivered || turn.native !== undefined)) {
            if (turn.abort.signal.aborted)
                await this.closeTurn(turn, { kind: 'aborted', reason: causeOf(turn.abort.signal) });
            else
                await this.fail(turn, failure ?? new Error('The native session closed'));
        }
    }
    async onEvent(live, event) {
        switch (event.type) {
            case 'ref':
                return void this.deps.saveRef(this, event.ref).catch((error) => this.deps.log(errorChain(error)));
            case 'mode':
                return void this.deps.saveMode(this, event.mode).catch((error) => this.deps.log(errorChain(error)));
            case 'endpoint':
                return void this.deps.saveEndpoint(this, event.endpoint).catch((error) => this.deps.log(errorChain(error)));
        }
        if (live.draining) {
            // The stopped turn's remaining output is dropped; its end lets new input through.
            if (event.type === 'turn-end') {
                live.draining = false;
                live.turnActive = false;
                this.settled(live);
                if (this.phase.kind === 'idle')
                    this.scheduleIdle();
            }
            return;
        }
        if (event.type === 'turn-start') {
            live.turnActive = true;
            if (event.inputIds.some((id) => this.stoppedInputs.delete(id)))
                return this.stopNative(live);
            return this.turnStart(event);
        }
        const turn = this.turn;
        if (!turn) {
            // Harnesses report output inside turns; outside one only a notice is kept, for the next turn.
            if (event.type === 'turn-end')
                live.turnActive = false;
            else if (event.type === 'notice')
                this.notices.push(event.text);
            else
                this.deps.log(`native ${event.type} outside a turn dropped`);
            return;
        }
        const writer = turn.writer;
        switch (event.type) {
            case 'call-start':
                return writer.callStart(() => 
                // Steers the harness took, and context that only dsh reads, enter at this boundary.
                this.inbox.claim(writer.turn, (message) => this.forwarded.get(message.id) === 'steer' || !isForwardable(message.source), false));
            case 'delta':
                return writer.delta(event.block, event.key, event.text);
            case 'tool-start':
                return writer.toolStart({ harness: this.deps.harness, tool: event.tool, activity: event.activity });
            case 'tool-progress':
                return writer.toolProgress(event.tool, event.output);
            case 'tool-end':
                return writer.toolEnd(event.tool, event.outcome);
            case 'todos':
                return writer.todos(event.id, event.todos);
            case 'call-end':
                if (event.contextWindow)
                    this.deps.contextWindow(this.modelId ?? this.deps.harness, event.contextWindow);
                return writer.callEnd(event.usage, event.contextWindow);
            case 'notice':
                return this.notice(event.text);
            case 'retry':
                return writer.retry(event.retry);
            case 'turn-end':
                live.turnActive = false;
                return this.turnEnd(turn, event);
        }
    }
    turnStart(event) {
        const current = this.turn;
        if (current && current.native === undefined && !current.abort.signal.aborted) {
            // The native turn the dsh turn's input started (or one that took its place).
            current.native = event.turn;
            current.writer.input(this.inbox.claimIds(current.writer.turn, event.inputIds));
            return;
        }
        this.nativeTurn(event);
    }
    /** A native turn no dsh turn is waiting for: show it in a dsh turn of its own. */
    nativeTurn(event) {
        const writer = this.transcript.openTurn();
        const turn = { writer, abort: new AbortController(), native: event.turn, sent: new Deferred(), delivered: true, done: new Deferred() };
        turn.sent.resolve();
        this.turn = turn;
        // Input sent earlier that this native turn runs (a queued steer, one kept across a stop).
        writer.input(this.inbox.claimIds(writer.turn, event.inputIds));
        this.showNotices(writer);
        if (this.phase.kind === 'idle') {
            this.start(async (phase) => {
                await this.untilClosed(turn);
                await this.drive(phase);
            });
        }
        return turn;
    }
    async turnEnd(turn, event) {
        const { signal } = turn.abort;
        let reason;
        if (signal.aborted)
            reason = { kind: 'aborted', reason: causeOf(signal) };
        else if (event.outcome === 'completed')
            reason = { kind: 'completed' };
        else if (event.outcome === 'failed')
            reason = { kind: 'error', error: { message: event.error ?? 'The native turn failed.', code: 'UNKNOWN' } };
        else
            reason = { kind: 'aborted', reason: { kind: 'hook', reason: `${HARNESS_NAMES[this.deps.harness]} stopped the turn` } };
        if (reason.kind === 'completed') {
            try {
                await this.dispatch.serial('agent/turn-stopping', { turn: turn.writer.turn, signal });
            }
            catch (error) {
                this.deps.log(`turn-stopping: ${errorChain(error)}`);
            }
        }
        if (reason.kind === 'error')
            this.dispatch.emit('agent/error', { turn: turn.writer.turn, step: turn.writer.step, error: new Error(reason.error.message) });
        const { final } = await this.closeTurn(turn, reason);
        if (reason.kind === 'completed' && event.cut && final) {
            void this.deps.committed(this, final.seq, event.cut, final.message).catch((error) => this.deps.log(errorChain(error)));
        }
    }
    /** Close the native process after a quiet period with no turn and no background work. */
    scheduleIdle() {
        clearTimeout(this.idleTimer);
        if (!this.native || this.lifetime.aborted)
            return;
        this.idleTimer = setTimeout(() => {
            const live = this.native;
            if (!live || live.closed)
                return;
            // Closing would kill subagents and background tasks; look again later.
            if (live.session.tasks().some((task) => task.background))
                return this.scheduleIdle();
            if (this.phase.kind !== 'idle' || this.turn || live.turnActive || live.draining)
                return;
            void this.closeNative();
        }, this.deps.idleMs);
        this.idleTimer.unref();
    }
    async closeNative() {
        clearTimeout(this.idleTimer);
        if (this.native)
            this.native.closed = true;
        this.native = undefined;
        await this.deps.close(this).catch((error) => this.deps.log(`close: ${errorChain(error)}`));
    }
    // ---- writes ----
    /** Run one write after the previous ones; writes never interleave. */
    write(operation) {
        const run = this.writes.then(operation);
        this.writes = run.catch(() => undefined);
        return run;
    }
    async runTodo(block, position) {
        // Through the factory's context, which injects the tools service; the scope sees the preset's tools.
        await this.loopCtx.tools.execute({
            calls: [block],
            signal: this.turn?.abort.signal ?? new AbortController().signal,
            agent: this,
            log: position,
        });
    }
}
