/**
 * NativeAgent over a Fake harness and real dsh Sessions: the scenarios of
 * bridge, steer, review and retry tests on the Agent-layer path, asserted on
 * the session's event sequence.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { renderRecurringReminderBatchFraming, renderReminderFraming } from '@deepseek-ai/dsh-schedule'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { FakeScript } from '../src/host/harness/fake.ts'
import type { NativeEvent, NativeRetry } from '../src/host/harness/types.ts'
import { RETRY_POLICY_KEY } from '../src/host/bridge/retry.ts'
import { emptyRecord } from '../src/host/store.ts'
import { ACTIVITY_TOOL } from '../src/shared/activity.ts'
import { PROVIDERS } from '../src/shared/types.ts'
import { agentWorld, settle, shape, texts } from './agent-support.ts'

const activity = { name: 'commandExecution', kind: 'shell' as const, title: 'Shell', summary: 'ls', command: 'ls' }
const cut = (at: string) => ({ ref: { harness: 'codex' as const, id: 'thread-1' }, at })

/** One native turn answering each input with plain text. */
const reply =
  (text = (input: string) => `re: ${input}`): FakeScript =>
  (session, input) =>
    session.emit(
      { type: 'turn-start', turn: input.id, origin: 'user', inputIds: [input.id] },
      { type: 'call-start', call: `c-${input.id}` },
      { type: 'delta', call: `c-${input.id}`, block: 'text', key: 'm', text: text(input.text) },
      { type: 'call-end', call: `c-${input.id}` },
      { type: 'turn-end', turn: input.id, outcome: 'completed' },
    )

const usages = (events: SessionEvent[]) => events.flatMap((event) => (event.type === 'assistant/message' ? [event.data.usage?.inputTokens] : []))

test('one native turn with a tool is one dsh turn: a step per call, each with its own usage', async () => {
  const w = await agentWorld((session, input) => {
    session.emit(
      { type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] },
      { type: 'call-start', call: 'c1' },
      { type: 'delta', call: 'c1', block: 'reasoning', key: 'r', text: 'thinking' },
      { type: 'delta', call: 'c1', block: 'text', key: 'm', text: 'before' },
      { type: 'tool-start', call: 'c1', tool: 'item-1', activity },
      { type: 'call-end', call: 'c1', usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 50 }, contextWindow: 200_000 },
    )
    setTimeout(
      () =>
        session.emit(
          { type: 'tool-end', tool: 'item-1', outcome: { status: 'completed', output: 'a.txt', exitCode: 0 } },
          { type: 'call-start', call: 'c2' },
          { type: 'delta', call: 'c2', block: 'text', key: 'm2', text: 'after' },
          { type: 'call-end', call: 'c2', usage: { inputTokens: 30, outputTokens: 5, cacheReadTokens: 160 } },
          { type: 'turn-end', turn: 't1', outcome: 'completed', cut: cut('t1') },
        ),
      10,
    )
  })
  try {
    w.send('list files')
    await w.idle()
    assert.deepEqual(shape(w.events), [
      'inbox next-turn +1',
      'turn/start 1',
      'inbox next-turn -1',
      'step/start 1.1',
      'system/message',
      'user user "list files"',
      'request/header',
      'request/context 200000',
      'assistant 1.1 [reasoning, "before", call:native_activity]',
      'tool/call 1.1 native_activity',
      'tool/result 1.1 completed',
      'step/end 1.1',
      'step/start 1.2',
      'assistant 1.2 ["after"]',
      'step/end 1.2',
      'turn/end 1 completed',
    ])
    assert.deepEqual(w.fake.sessions[0]!.sent.map(({ input, mode }) => [mode, input.text]), [['turn', 'list files']])
    assert.deepEqual(usages(w.events), [100, 30])
    assert.equal(w.ctx.tokenMeter.contextPressure(w.agent.session).pressureTokens, 190)
    const call = w.events.find((event) => event.type === 'tool/call')
    assert.deepEqual(call?.type === 'tool/call' && JSON.parse(call.data.arguments), { harness: 'codex', tool: 'item-1', activity })
    const result = w.events.find((event) => event.type === 'tool/result')
    assert.deepEqual(result?.type === 'tool/result' && result.data.meta, { status: 'completed', output: 'a.txt', exitCode: 0 })
    // The checkpoint is the native cut plus dsh's final assistant event.
    const final = w.events.findLast((event) => event.type === 'assistant/message')
    assert.deepEqual(w.committed, [{ seq: final!.seq, at: 't1' }])
    assert.deepEqual(w.store.records.get(w.agent.id)?.checkpoints.map((checkpoint) => checkpoint.cut.at), ['t1'])
    assert.deepEqual(w.statuses, ['running', 'idle'])
    assert.deepEqual(w.errors, [])
  } finally {
    await w.close()
  }
})

test('live frames stream each call and end on the committed assistant event', async () => {
  const w = await agentWorld(reply())
  try {
    w.send('hi')
    await w.idle()
    const kinds = w.frames.map((frame) => frame.type)
    assert.equal(kinds[0], 'start')
    assert.equal(kinds.at(-1), 'end')
    assert.ok(kinds.slice(1, -1).every((kind) => kind === 'chunk'))
    const end = w.frames.at(-1)!
    const message = w.events.find((event) => event.type === 'assistant/message')!
    assert.deepEqual(end.type === 'end' && end.outcome, { kind: 'committed', eventType: 'assistant/message', seq: message.seq })
    const revisions = w.frames.map((frame) => frame.revision)
    assert.deepEqual(revisions, [...revisions].sort((a, b) => a - b))
  } finally {
    await w.close()
  }
})

test('the first step reserves the system head, so dsh’s loop can continue the session', async () => {
  const w = await agentWorld(reply())
  try {
    w.send('one')
    await w.idle()
    w.send('two')
    await w.idle()
    const session = w.agent.session
    const head = w.events.find((event) => event.seq === session.surface.nodes[0])
    assert.equal(head?.type, 'system/message')
    assert.deepEqual(head?.type === 'system/message' && head.data.message.content, [])
    assert.equal(w.events.filter((event) => event.type === 'system/message').length, 1)
    assert.deepEqual(shape(w.events).slice(2, 6), ['inbox next-turn -1', 'step/start 1.1', 'system/message', 'user user "one"'])
    // dsh's loop taking the session over admits its instructions after the head; close() reads the log back.
    session.append('turn/start', { turn: 3 })
    session.append('step/start', { turn: 3, step: 1 })
    const instructions = createMessage({
      role: 'system',
      content: [{ type: 'text', text: 'You are dsh.' }],
      source: { kind: 'system-prompt', reset: true, complete: true, sections: [{ name: 'persona', state: 'active', order: 0, contentIndex: 0 }] },
    })
    session.append('system/message', { turn: 3, step: 1, message: instructions }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 3, step: 1 })
    session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
  } finally {
    await w.close()
  }
})

test('the inbox writes follow dsh’s loop, so its inbox projection agrees', async () => {
  let release!: () => void
  const w = await agentWorld((session, input) => {
    if (input.text !== 'first') return reply()(session, input, 'turn')
    session.emit({ type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] }, { type: 'call-start', call: 'c1' })
    release = () =>
      session.emit(
        { type: 'delta', call: 'c1', block: 'text', key: 'm', text: 'one' },
        { type: 'call-end', call: 'c1' },
        { type: 'turn-end', turn: 't1', outcome: 'completed' },
      )
  })
  try {
    w.send('first')
    await settle()
    const queued = w.send('second')
    const view = () => w.ctx.sessionProjections.getProjections(w.agent.session, ['inbox']).values.inbox as unknown as { 'next-turn': { id: string }[] }
    assert.deepEqual(w.agent.inbox.nextTurn.map((message) => message.id), [queued.id])
    assert.deepEqual(view()['next-turn'].map((message) => message.id), [queued.id])
    release()
    await settle(60)
    await w.idle()
    assert.deepEqual(w.agent.inbox.nextTurn, [])
    assert.deepEqual(view()['next-turn'], [])
    // Both were admitted and then shown; nothing is left for the page to draw as still on its way in.
    const { admitting, settled } = w.ctx.sessionProjections.getProjections(w.agent.session, ['admitting']).values.admitting!
    assert.deepEqual(admitting, [])
    assert.deepEqual(settled.map((entry) => entry.outcome), ['committed', 'committed'])
    assert.deepEqual(texts(w.events), ['one', 're: second'])
    assert.deepEqual(shape(w.events).filter((line) => line.startsWith('turn/')), ['turn/start 1', 'turn/end 1 completed', 'turn/start 2', 'turn/end 2 completed'])
  } finally {
    await w.close()
  }
})

test('input that is only a dsh notice is recorded without reaching the harness', async () => {
  let opens = 0
  const w = await agentWorld(reply())
  const open = w.runtime.session.bind(w.runtime)
  w.runtime.session = (...args: Parameters<typeof open>) => {
    opens++
    return open(...args)
  }
  try {
    w.agent.followup(
      createUserMessage({ content: [{ type: 'text', text: 'permission changed' }], source: { kind: 'permission-notice' } as never }),
    )
    await w.idle()
    assert.equal(opens, 0)
    assert.equal(w.fake.sessions.length, 0)
    assert.deepEqual(shape(w.events), [
      'inbox next-turn +1',
      'turn/start 1',
      'inbox next-turn -1',
      'step/start 1.1',
      'system/message',
      'user permission-notice "permission changed"',
      'step/end 1.1',
      'turn/end 1 completed',
    ])
  } finally {
    await w.close()
  }
})

test('a /native message is answered by the host and never reaches the harness', async () => {
  const asked: string[] = []
  const w = await agentWorld(reply(), {
    control: async (_agent, argument) => {
      asked.push(argument)
      return { kind: 'success', text: 'model fable' }
    },
  })
  try {
    w.send('/native model fable')
    await w.idle()
    assert.deepEqual(asked, ['model fable'])
    assert.equal(w.fake.sessions.length, 0)
    assert.deepEqual(shape(w.events), [
      'inbox next-turn +1',
      'turn/start 1',
      'inbox next-turn -1',
      'step/start 1.1',
      'system/message',
      'user user "/native model fable"',
      'request/header',
      'assistant 1.1 ["model fable\n\n"]',
      'step/end 1.1',
      'turn/end 1 completed',
    ])
  } finally {
    await w.close()
  }
})

test('a /native line that comes with ordinary input is answered, and the rest goes to the harness', async () => {
  const w = await agentWorld(reply(), { control: async () => ({ kind: 'success', text: 'model fable' }) })
  try {
    w.agent.inject(createUserMessage({ content: [{ type: 'text', text: '/native model fable' }], source: { kind: 'user' } }))
    w.send('hello')
    await w.idle()
    assert.deepEqual(w.fake.sessions[0]!.sent.map(({ input }) => input.text), ['hello'])
    // The reply leads the harness's answer in the same step.
    assert.deepEqual(shape(w.events).slice(5), [
      'step/start 1.1',
      'system/message',
      'user user "/native model fable"',
      'user user "hello"',
      'request/header',
      'assistant 1.1 ["model fable\n\n", "re: hello"]',
      'step/end 1.1',
      'turn/end 1 completed',
    ])
  } finally {
    await w.close()
  }
})

test('a /native line steered into a running turn waits and gets a turn of its own', async () => {
  let release!: () => void
  const w = await agentWorld(
    (session, input) => {
      session.emit(
        { type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] },
        { type: 'call-start', call: 'c1' },
        { type: 'tool-start', call: 'c1', tool: 'item-1', activity },
        { type: 'call-end', call: 'c1' },
      )
      release = () =>
        session.emit(
          { type: 'tool-end', tool: 'item-1', outcome: { status: 'completed' } },
          { type: 'call-start', call: 'c2' },
          { type: 'delta', call: 'c2', block: 'text', key: 'm', text: 'done' },
          { type: 'call-end', call: 'c2' },
          { type: 'turn-end', turn: 't1', outcome: 'completed' },
        )
    },
    { control: async (_agent, argument) => ({ kind: 'success', text: `switched: ${argument}` }) },
  )
  try {
    w.send('start')
    await settle()
    w.steer('/native effort high')
    await settle()
    assert.deepEqual(w.fake.sessions[0]!.sent.map(({ input, mode }) => [mode, input.text]), [['turn', 'start']])
    release()
    await w.idle()
    assert.equal(w.fake.sessions[0]!.sent.length, 1)
    assert.deepEqual(shape(w.events).slice(-9), [
      'step/end 1.2',
      'turn/end 1 completed',
      'turn/start 2',
      'inbox next-step -1',
      'step/start 2.1',
      'user user "/native effort high"',
      'assistant 2.1 ["switched: effort high\n\n"]',
      'step/end 2.1',
      'turn/end 2 completed',
    ])
  } finally {
    await w.close()
  }
})

test('a /native line whose handler fails still answers, with the failure', async () => {
  const w = await agentWorld(reply(), {
    control: async () => {
      throw new Error('the catalog is gone')
    },
  })
  try {
    w.send('/native')
    await w.idle()
    assert.deepEqual(texts(w.events), ['/native: the catalog is gone\n\n'])
    assert.deepEqual(w.errors, [])
    assert.equal(shape(w.events).at(-1), 'turn/end 1 completed')
  } finally {
    await w.close()
  }
})

/** A task's reminder as dsh's Schedule delivers it: its own framing, with `followup`. */
const scheduled = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'schedule' } as never })
const reminder = (prompt: string) =>
  scheduled(renderReminderFraming({ id: 'schedule-1' as never, prompt, scheduledAt: '2026-12-13T01:00:00.000Z' }))

test('a scheduled task reaches the harness as its instruction; dsh keeps the reminder as written', async () => {
  const w = await agentWorld(reply())
  try {
    const sent = reminder('/review the totals\nand report')
    w.agent.followup(sent)
    await w.idle()
    assert.deepEqual(w.fake.sessions[0]!.sent.map(({ input, mode }) => [mode, input.id, input.text]), [['turn', sent.id, '/review the totals\nand report']])
    const shown = w.events.find((event) => event.type === 'user/message')
    assert.deepEqual(shown?.type === 'user/message' && [shown.data.source.kind, shown.data.content], ['schedule', sent.content])
    assert.deepEqual(texts(w.events), ['re: /review the totals\nand report'])
    assert.equal(shape(w.events).at(-1), 'turn/end 1 completed')
    assert.deepEqual(w.errors, [])
  } finally {
    await w.close()
  }
})

test('the /native lines a scheduled task leads with run before the harness is opened', async () => {
  const order: string[] = []
  const w = await agentWorld(
    (session, input, mode) => {
      order.push(`sent: ${input.text}`)
      reply()(session, input, mode)
    },
    {
      control: async (_agent, argument) => {
        order.push(`native ${argument}, ${w.fake.sessions.length} open`)
        return { kind: 'success', text: `set ${argument}` }
      },
    },
  )
  try {
    w.agent.followup(reminder('/native model fable high\n\n/native mode plan\ncheck the release notes'))
    await w.idle()
    assert.deepEqual(order, ['native model fable high, 0 open', 'native mode plan, 0 open', 'sent: check the release notes'])
    // The replies lead the harness's answer, as a typed line's reply does.
    assert.deepEqual(texts(w.events), ['set model fable high\n\n', 'set mode plan\n\n', 're: check the release notes'])
    assert.equal(shape(w.events).at(-1), 'turn/end 1 completed')
  } finally {
    await w.close()
  }
})

test('a scheduled task that is only /native lines switches and sends nothing', async () => {
  const w = await agentWorld(reply(), { control: async (_agent, argument) => ({ kind: 'success', text: `set ${argument}` }) })
  try {
    w.agent.followup(reminder('/native model fable'))
    await w.idle()
    assert.equal(w.fake.sessions.length, 0)
    assert.deepEqual(texts(w.events), ['set model fable\n\n'])
    assert.equal(shape(w.events).at(-1), 'turn/end 1 completed')
  } finally {
    await w.close()
  }
})

test('a /native line of a scheduled task that fails stops the task before anything reaches the harness', async () => {
  const stopped = '(the scheduled task was not started / 定时任务没有开始)'
  const cases: [task: string, error: string, shown: string[]][] = [
    // The handler refuses it; the line before it had already run and stays shown.
    ['/native mode plan\n/native model fabel\ncheck the release notes', `/native model fabel: Unknown model fabel ${stopped}`, ['set mode plan\n\n']],
    // The handler breaks.
    ['/native effort max\ncheck the release notes', `/native effort max: the catalog is gone ${stopped}`, []],
    // A line that only asks what there is: nobody is there to pick.
    ['/native model\ncheck the release notes', `/native model: a scheduled task names the value to switch to / 定时任务里要写明切换到哪个值 ${stopped}`, []],
  ]
  for (const [task, error, shown] of cases) {
    const asked: string[] = []
    const w = await agentWorld(reply(), {
      control: async (_agent, argument) => {
        asked.push(argument)
        if (argument.startsWith('effort')) throw new Error('the catalog is gone')
        return argument.startsWith('model') ? { kind: 'error', text: 'Unknown model fabel' } : { kind: 'success', text: `set ${argument}` }
      },
    })
    try {
      w.agent.followup(reminder(task))
      await w.idle()
      assert.equal(w.fake.sessions.length, 0)
      assert.equal(shape(w.events).at(-1), `turn/end 1 error ${error}`)
      assert.deepEqual(texts(w.events), shown)
      assert.equal(w.errors.length, 1)
      assert.ok(!asked.includes('model'))
      // The session is not stuck: the next message runs.
      w.send('hello')
      await w.idle()
      assert.deepEqual(w.fake.sessions[0]!.sent.map(({ input }) => input.text), ['hello'])
    } finally {
      await w.close()
    }
  }
})

test('a scheduled message that is not one reminder goes to the harness as dsh wrote it', async () => {
  const batch = (first: string) =>
    renderRecurringReminderBatchFraming([
      { record: { id: 'schedule-1' as never, prompt: first }, occurrenceAt: '2026-12-13T01:00:00.000Z' },
      { record: { id: 'schedule-2' as never, prompt: 'two' }, occurrenceAt: '2026-12-13T01:00:00.000Z' },
    ])
  for (const [text, notices] of [
    [batch('one'), 0],
    // Its /native lines cannot be told apart from the tasks around them: they are not run, and the turn says so.
    [batch('/native model fable\none'), 1],
  ] as const) {
    const asked: string[] = []
    const w = await agentWorld(reply(() => 'done'), {
      control: async (_agent, argument) => {
        asked.push(argument)
        return { kind: 'success', text: 'set' }
      },
    })
    try {
      w.agent.followup(scheduled(text))
      await w.idle()
      assert.deepEqual(w.fake.sessions[0]!.sent.map(({ input }) => input.text), [text])
      assert.deepEqual(asked, [])
      const said = texts(w.events)
      assert.equal(said.length, notices + 1)
      assert.equal(said.at(-1), 'done')
      if (notices) assert.match(said[0]!, /^The \/native lines in this scheduled message were not run/)
    } finally {
      await w.close()
    }
  }
})

test('a scheduled task that arrives as a steer is not steered: it gets a turn of its own', async () => {
  let release!: () => void
  const w = await agentWorld(
    (session, input, mode) => {
      if (input.text !== 'start') return reply()(session, input, mode)
      session.emit(
        { type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] },
        { type: 'call-start', call: 'c1' },
        { type: 'tool-start', call: 'c1', tool: 'item-1', activity },
        { type: 'call-end', call: 'c1' },
      )
      release = () =>
        session.emit(
          { type: 'tool-end', tool: 'item-1', outcome: { status: 'completed' } },
          { type: 'call-start', call: 'c2' },
          { type: 'delta', call: 'c2', block: 'text', key: 'm', text: 'done' },
          { type: 'call-end', call: 'c2' },
          { type: 'turn-end', turn: 't1', outcome: 'completed' },
        )
    },
    { control: async (_agent, argument) => ({ kind: 'success', text: `set ${argument}` }) },
  )
  try {
    w.send('start')
    await settle()
    w.agent.steer(reminder('/native effort high\nthen this'))
    await settle()
    assert.deepEqual(w.fake.sessions[0]!.sent.map(({ input, mode }) => [mode, input.text]), [['turn', 'start']])
    release()
    await w.idle()
    assert.deepEqual(w.fake.sessions[0]!.sent.map(({ input, mode }) => [mode, input.text]), [['turn', 'start'], ['turn', 'then this']])
    assert.deepEqual(texts(w.events).slice(-2), ['set effort high\n\n', 're: then this'])
    assert.deepEqual(shape(w.events).filter((line) => line.startsWith('turn/')), ['turn/start 1', 'turn/end 1 completed', 'turn/start 2', 'turn/end 2 completed'])
  } finally {
    await w.close()
  }
})

test('a steer goes to the running native turn at once and shows where the harness takes it', async () => {
  let release!: () => void
  const w = await agentWorld((session, input, mode) => {
    if (mode === 'steer') return
    session.emit(
      { type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] },
      { type: 'call-start', call: 'c1' },
      { type: 'tool-start', call: 'c1', tool: 'item-1', activity },
      { type: 'call-end', call: 'c1' },
    )
    release = () =>
      session.emit(
        { type: 'tool-end', tool: 'item-1', outcome: { status: 'completed' } },
        { type: 'call-start', call: 'c2' },
        { type: 'delta', call: 'c2', block: 'text', key: 'm', text: 'done' },
        { type: 'call-end', call: 'c2' },
        { type: 'turn-end', turn: 't1', outcome: 'completed' },
      )
  })
  try {
    w.send('start')
    await settle()
    w.steer('also this')
    await settle()
    // Sent before the harness reached a step boundary; dsh still lists it as pending.
    assert.deepEqual(w.fake.sessions[0]!.sent.map(({ input, mode }) => [mode, input.text]), [['turn', 'start'], ['steer', 'also this']])
    assert.deepEqual(w.agent.inbox.nextStep.map((message) => message.content), [[{ type: 'text', text: 'also this' }]])
    release()
    await w.idle()
    assert.deepEqual(shape(w.events).slice(-9), [
      'inbox next-step +1',
      'tool/result 1.1 completed',
      'step/end 1.1',
      'inbox next-step -1',
      'step/start 1.2',
      'user user "also this"',
      'assistant 1.2 ["done"]',
      'step/end 1.2',
      'turn/end 1 completed',
    ])
    assert.equal(w.fake.sessions[0]!.sent.length, 2)
  } finally {
    await w.close()
  }
})

test('stopping during a native tool interrupts the harness, closes the turn at once and drops the late output', async () => {
  const w = await agentWorld((session, input) => {
    session.onInterrupt = () =>
      setTimeout(
        () =>
          session.emit(
            { type: 'delta', call: 'c1', block: 'text', key: 'late', text: 'late output' },
            { type: 'turn-end', turn: 't1', outcome: 'interrupted' },
          ),
        5,
      )
    session.emit(
      { type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] },
      { type: 'call-start', call: 'c1' },
      { type: 'delta', call: 'c1', block: 'text', key: 'm', text: 'working' },
      { type: 'tool-start', call: 'c1', tool: 'item-1', activity },
      { type: 'call-end', call: 'c1' },
    )
  })
  try {
    w.send('long job')
    await settle()
    w.agent.cancel({ kind: 'user' }, { keepInbox: true })
    await w.idle()
    await settle()
    assert.equal(w.fake.sessions[0]!.interrupts, 1)
    assert.deepEqual(shape(w.events).slice(-5), [
      'assistant 1.1 ["working", call:native_activity]',
      'tool/call 1.1 native_activity',
      'tool/result 1.1 interrupted',
      'step/end 1.1',
      'turn/end 1 aborted user',
    ])
    assert.ok(!texts(w.events).some((text) => text.includes('late output')))
  } finally {
    await w.close()
  }
})

test('stopping mid-call keeps what was streamed as an interrupted message', async () => {
  const w = await agentWorld((session, input) => {
    session.onInterrupt = () => setTimeout(() => session.emit({ type: 'turn-end', turn: 't1', outcome: 'interrupted' }), 5)
    session.emit(
      { type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] },
      { type: 'call-start', call: 'c1' },
      { type: 'delta', call: 'c1', block: 'text', key: 'm', text: 'half an ans' },
    )
  })
  try {
    w.send('go')
    await settle()
    w.agent.cancel({ kind: 'user' }, { keepInbox: true })
    await w.idle()
    assert.deepEqual(shape(w.events).slice(-3), ['assistant 1.1 ["half an ans"] interrupted', 'step/end 1.1', 'turn/end 1 aborted user'])
  } finally {
    await w.close()
  }
})

test('wake runs input a stop left pending, without a new message, and does nothing when none is', async () => {
  const w = await agentWorld((session, input, mode) => {
    if (input.text !== 'long job') return reply((text) => `re: ${text}`)(session, input, mode)
    session.onInterrupt = () => setTimeout(() => session.emit({ type: 'turn-end', turn: 't1', outcome: 'interrupted' }), 5)
    session.emit({ type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] })
  })
  const users = () => shape(w.events).filter((line) => line.startsWith('user '))
  try {
    w.agent.wake()
    await w.idle()
    assert.deepEqual(w.statuses, [])

    w.send('long job')
    await settle()
    w.send('queued')
    w.agent.cancel({ kind: 'user' }, { keepInbox: true })
    await w.idle()
    assert.deepEqual(users(), ['user user "long job"'])
    w.agent.wake()
    await w.idle()
    assert.deepEqual(users(), ['user user "long job"', 'user user "queued"'])
    assert.deepEqual(texts(w.events), ['re: queued'])

    // A wake while the stopped turn is still closing is kept until it has closed.
    w.send('long job')
    await settle()
    w.send('queued again')
    w.agent.cancel({ kind: 'user' }, { keepInbox: true })
    w.agent.wake()
    await w.idle()
    assert.deepEqual(texts(w.events), ['re: queued', 're: queued again'])
  } finally {
    await w.close()
  }
})

test('a native turn nobody sent input for opens a dsh turn without a message or trigger card', async () => {
  const w = await agentWorld(reply(() => 'started a background job'))
  try {
    w.send('run in background')
    await w.idle()
    const background: NativeEvent[] = [
      { type: 'turn-start', turn: 't2', origin: 'native', inputIds: [] },
      { type: 'call-start', call: 'c2' },
      { type: 'delta', call: 'c2', block: 'text', key: 'm', text: 'background job finished' },
      { type: 'call-end', call: 'c2' },
      { type: 'turn-end', turn: 't2', outcome: 'completed' },
    ]
    const before = w.events.length
    w.fake.sessions[0]!.emit(...background)
    await w.idle()
    assert.equal(w.fake.sessions[0]!.sent.length, 1)
    assert.deepEqual(shape(w.events.slice(before)), [
      'turn/start 2',
      'step/start 2.1',
      'assistant 2.1 ["background job finished"]',
      'step/end 2.1',
      'turn/end 2 completed',
    ])
    assert.deepEqual(w.statuses, ['running', 'idle', 'running', 'idle'])
  } finally {
    await w.close()
  }
})

test('several calls of one native turn, with and without tools, stay one dsh turn', async () => {
  const w = await agentWorld((session, input) =>
    session.emit(
      { type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] },
      { type: 'call-start', call: 'c1' },
      { type: 'delta', call: 'c1', block: 'text', key: 'm', text: 'part one' },
      { type: 'call-end', call: 'c1', usage: { inputTokens: 10, outputTokens: 1 } },
      { type: 'call-start', call: 'c2' },
      { type: 'delta', call: 'c2', block: 'text', key: 'm', text: 'part two' },
      { type: 'call-end', call: 'c2', usage: { inputTokens: 20, outputTokens: 2 } },
      { type: 'turn-end', turn: 't1', outcome: 'completed' },
      // Right behind: a turn the harness started for input sent earlier, then one nobody sent.
      { type: 'turn-start', turn: 't2', origin: 'user', inputIds: ['queued-slash'] },
      { type: 'call-start', call: 'c3' },
      { type: 'delta', call: 'c3', block: 'text', key: 'm', text: 'queued' },
      { type: 'call-end', call: 'c3' },
      { type: 'turn-end', turn: 't2', outcome: 'completed' },
      { type: 'turn-start', turn: 't3', origin: 'native', inputIds: [] },
      { type: 'call-start', call: 'c4' },
      { type: 'delta', call: 'c4', block: 'text', key: 'm', text: 'background done' },
      { type: 'call-end', call: 'c4' },
      { type: 'turn-end', turn: 't3', outcome: 'completed' },
    ),
  )
  try {
    w.send('go')
    await settle(60)
    await w.idle()
    assert.deepEqual(usages(w.events).slice(0, 2), [10, 20])
    assert.deepEqual(texts(w.events), ['part one', 'part two', 'queued', 'background done'])
    const lines = shape(w.events)
    assert.deepEqual(lines.filter((line) => line.startsWith('turn/start') || line.startsWith('step/start')), [
      'turn/start 1',
      'step/start 1.1',
      'step/start 1.2',
      'turn/start 2',
      'step/start 2.1',
      'turn/start 3',
      'step/start 3.1',
    ])
    // dsh writes no notice of its own for native work.
    assert.equal(lines.filter((line) => line.startsWith('user ')).length, 1)
  } finally {
    await w.close()
  }
})

test('a permission mode the harness switched to by itself becomes the session pick', async () => {
  const w = await agentWorld((session, input) =>
    session.emit(
      { type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] },
      { type: 'mode', mode: 'auto' },
      { type: 'call-start', call: 'c1' },
      { type: 'delta', call: 'c1', block: 'text', key: 'm', text: 'planned' },
      { type: 'call-end', call: 'c1' },
      { type: 'turn-end', turn: 't1', outcome: 'completed' },
    ),
  )
  try {
    await w.store.update(w.agent.id, () => ({ ...emptyRecord('codex'), settings: { mode: 'plan' } }))
    w.send('go')
    await settle(60)
    await w.idle()
    assert.equal((await w.store.read(w.agent.id))?.settings.mode, 'auto')
  } finally {
    await w.close()
  }
})

test("the harness's task list lands in dsh's todo list through dsh's todo tool, without a native card", async () => {
  const todos = [
    { content: 'Read the code', status: 'completed' as const },
    { content: 'Change it', status: 'in_progress' as const },
    { content: '  ', status: 'pending' as const },
    { content: 'Change it', status: 'pending' as const },
  ]
  const w = await agentWorld((session, input) =>
    session.emit(
      { type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] },
      { type: 'call-start', call: 'c1' },
      { type: 'todos', id: 'todo-1', todos },
      { type: 'call-end', call: 'c1' },
      { type: 'call-start', call: 'c2' },
      { type: 'delta', call: 'c2', block: 'text', key: 'm', text: 'on it' },
      { type: 'call-end', call: 'c2' },
      { type: 'turn-end', turn: 't1', outcome: 'completed' },
    ),
  )
  try {
    w.send('go')
    await settle(60)
    await w.idle()
    const written = w.events.filter((event) => event.type === 'todo/write')
    assert.equal(written.length, 1)
    assert.deepEqual((written[0]!.data as { todos: unknown }).todos, [
      { content: 'Read the code', status: 'completed' },
      { content: 'Change it', status: 'in_progress' },
    ])
    assert.ok(!w.events.some((event) => event.type === 'tool/call' && event.data.name === ACTIVITY_TOOL))
    assert.deepEqual(shape(w.events).filter((line) => line.startsWith('tool/') || line.startsWith('step/')), [
      'step/start 1.1',
      'tool/call 1.1 todo_write',
      'tool/result 1.1',
      'step/end 1.1',
      'step/start 1.2',
      'step/end 1.2',
    ])
  } finally {
    await w.close()
  }
})

test('a stop mid-call keeps the streamed text and drops the todo call that never ran; the log reads back', async () => {
  const w = await agentWorld((session, input) => {
    session.onInterrupt = () => setTimeout(() => session.emit({ type: 'turn-end', turn: 't1', outcome: 'interrupted' }), 5)
    session.emit(
      { type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] },
      { type: 'call-start', call: 'c1' },
      { type: 'todos', id: 'todo-1', todos: [{ content: 'Read the code', status: 'in_progress' }] },
      { type: 'delta', call: 'c1', block: 'text', key: 'm', text: 'working' },
    )
  })
  try {
    w.send('go')
    await settle()
    w.agent.cancel({ kind: 'user' }, { keepInbox: true })
    await w.idle()
    assert.deepEqual(shape(w.events).slice(-3), ['assistant 1.1 ["working"] interrupted', 'step/end 1.1', 'turn/end 1 aborted user'])
    assert.ok(!w.events.some((event) => event.type === 'todo/write'))
  } finally {
    await w.close()
  }
})

test('a referenced session snapshot a pre-step listener attaches reaches the harness with the message', async () => {
  const w = await agentWorld(reply(() => 'ok'))
  try {
    w.ctx.on(
      'agent/pre-step',
      async (_event, next) => {
        const decision = await next()
        if (decision.kind === 'reject') return decision
        return {
          ...decision,
          messages: decision.messages.flatMap((message) =>
            message.source.kind === 'user'
              ? [
                  message,
                  createUserMessage({
                    content: [{ type: 'text', text: '## Referenced sessions\nuser: login 500s' }],
                    source: { kind: 'session-reference', form: 'recall', version: 1, references: [] } as never,
                  }),
                ]
              : [message],
          ),
        }
      },
      { prepend: true },
    )
    w.send('see @fix-login')
    await w.idle()
    const sent = w.fake.sessions[0]!.sent.map((entry) => entry.input.text)
    assert.equal(sent.length, 1)
    assert.match(sent[0]!, /see @fix-login/)
    assert.match(sent[0]!, /## Referenced sessions/)
    assert.deepEqual(shape(w.events).filter((line) => line.startsWith('user ')), [
      'user user "see @fix-login"',
      'user session-reference "## Referenced sessions\nuser: login 500s"',
    ])
  } finally {
    await w.close()
  }
})

test('a pre-step listener that rejects the step blocks the turn before anything is sent', async () => {
  const w = await agentWorld(reply())
  try {
    w.ctx.on('agent/pre-step', async () => ({ kind: 'reject' }), { prepend: true })
    w.send('hi')
    await w.idle()
    assert.equal(w.fake.sessions.length, 0)
    assert.deepEqual(shape(w.events).slice(-1), ['turn/end 1 blocked'])
  } finally {
    await w.close()
  }
})

test('foreground work runs with the agent as its initiator, and turn-stopping runs before turn/end', async () => {
  const w = await agentWorld(reply())
  try {
    const seen: unknown[] = []
    w.ctx.on('agent/pre-step', async (_event, next) => {
      seen.push(w.ctx.agents.currentInitiator())
      return next()
    })
    w.ctx.on('agent/turn-stopping', ({ turn }) => {
      seen.push(`stopping ${turn}`)
      seen.push(shape(w.events).at(-1))
    })
    w.send('hi')
    await w.idle()
    assert.deepEqual(seen, [w.agent, 'stopping 1', 'step/end 1.1'])
  } finally {
    await w.close()
  }
})

test('a steer the harness still runs after a stop is shown once and never sent twice', async () => {
  let steerId = ''
  const w = await agentWorld((session, input, mode) => {
    if (mode === 'steer') {
      steerId = input.id
      return
    }
    if (input.text !== 'long job') return
    // Like Claude's queue or the Codex adapter's resend: the dropped steer runs as the next native turn.
    session.onInterrupt = () =>
      setTimeout(() => {
        session.emit({ type: 'turn-end', turn: 't1', outcome: 'interrupted' })
        session.emit(
          { type: 'turn-start', turn: 't2', origin: 'user', inputIds: [steerId] },
          { type: 'call-start', call: 'c2' },
          { type: 'delta', call: 'c2', block: 'text', key: 'm', text: 'handled the steer' },
          { type: 'call-end', call: 'c2' },
          { type: 'turn-end', turn: 't2', outcome: 'completed' },
        )
      }, 20)
    session.emit(
      { type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] },
      { type: 'call-start', call: 'c1' },
      { type: 'delta', call: 'c1', block: 'text', key: 'm', text: 'working' },
    )
  })
  try {
    w.send('long job')
    await settle()
    w.steer('also this')
    await settle()
    w.agent.cancel({ kind: 'user' }, { keepInbox: true })
    await settle(150)
    await w.idle()
    assert.deepEqual(w.fake.sessions[0]!.sent.map((entry) => [entry.mode, entry.input.text]), [
      ['turn', 'long job'],
      ['steer', 'also this'],
    ])
    assert.equal(texts(w.events).filter((text) => text.includes('handled the steer')).length, 1)
    const second = shape(w.events).slice(shape(w.events).indexOf('turn/start 2'))
    assert.deepEqual(second.slice(0, 4), ['turn/start 2', 'inbox next-step -1', 'step/start 2.1', 'user user "also this"'])
    assert.deepEqual(w.agent.inbox.nextStep, [])
  } finally {
    await w.close()
  }
})

test('a step stopped while the session is being prepared sends nothing', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const w = await agentWorld(undefined, { prepare: () => gate })
  try {
    w.send('hello')
    await settle()
    w.agent.cancel({ kind: 'user' })
    release()
    await w.idle()
    assert.equal(w.fake.sessions[0]?.sent.length ?? 0, 0)
    assert.deepEqual(shape(w.events).slice(-1), ['turn/end 1 aborted user'])
  } finally {
    await w.close()
  }
})

test('input sent right after a stop waits for the stopped native turn and starts a new one', async () => {
  const w = await agentWorld((session, input, mode) => {
    if (input.text !== 'long job') {
      session.emit(
        { type: 'turn-start', turn: 't2', origin: 'user', inputIds: [input.id] },
        { type: 'call-start', call: 'c2' },
        { type: 'delta', call: 'c2', block: 'text', key: 'm', text: `answer (${mode})` },
        { type: 'call-end', call: 'c2' },
        { type: 'turn-end', turn: 't2', outcome: 'completed' },
      )
      return
    }
    session.onInterrupt = () => setTimeout(() => session.emit({ type: 'turn-end', turn: 't1', outcome: 'interrupted' }), 40)
    session.emit(
      { type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] },
      { type: 'call-start', call: 'c1' },
      { type: 'delta', call: 'c1', block: 'text', key: 'm', text: 'working' },
    )
  })
  try {
    w.send('long job')
    await settle()
    w.agent.cancel({ kind: 'user' }, { keepInbox: true })
    w.send('next question')
    await settle(120)
    await w.idle()
    assert.deepEqual(w.fake.sessions[0]!.sent.map((entry) => [entry.input.text, entry.mode]), [
      ['long job', 'turn'],
      ['next question', 'turn'],
    ])
    assert.ok(texts(w.events).includes('answer (turn)'))
    assert.deepEqual(shape(w.events).filter((line) => line.startsWith('turn/')), [
      'turn/start 1',
      'turn/end 1 aborted user',
      'turn/start 2',
      'turn/end 2 completed',
    ])
  } finally {
    await w.close()
  }
})

test('a stop that keeps the inbox leaves queued turns parked until new input wakes the agent', async () => {
  const w = await agentWorld((session, input) => {
    if (input.text === 'long job') {
      session.onInterrupt = () => setTimeout(() => session.emit({ type: 'turn-end', turn: 't1', outcome: 'interrupted' }), 5)
      session.emit({ type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] })
      return
    }
    reply()(session, input, 'turn')
  })
  try {
    w.send('long job')
    await settle()
    w.send('queued')
    w.agent.cancel({ kind: 'user' }, { keepInbox: true })
    await settle(60)
    await w.idle()
    assert.deepEqual(w.agent.inbox.nextTurn.map((message) => message.content), [[{ type: 'text', text: 'queued' }]])
    assert.equal(w.fake.sessions[0]!.sent.length, 1)
    w.send('wake up')
    await settle(60)
    await w.idle()
    assert.deepEqual(texts(w.events), ['re: queued', 're: wake up'])
  } finally {
    await w.close()
  }
})

test('a turn stopped before its native turn started stops that native turn when it does, without holding new input', async () => {
  const w = await agentWorld((session, input) => {
    if (input.text !== 'slow start') return reply()(session, input, 'turn')
    // The harness took the input but starts its turn late, after the stop already came.
    setTimeout(() => {
      session.onInterrupt = () => session.emit({ type: 'turn-end', turn: 't1', outcome: 'interrupted' })
      session.emit(
        { type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] },
        { type: 'call-start', call: 'c1' },
        { type: 'delta', call: 'c1', block: 'text', key: 'm', text: 'should not show' },
      )
    }, 40)
  })
  try {
    w.send('slow start')
    await settle(10)
    w.agent.cancel({ kind: 'user' }, { keepInbox: true })
    await w.idle()
    await settle(60)
    assert.equal(w.fake.sessions[0]!.interrupts, 2)
    w.send('next')
    await w.idle()
    assert.deepEqual(texts(w.events), ['re: next'])
    assert.deepEqual(shape(w.events).filter((line) => line.startsWith('turn/')), [
      'turn/start 1',
      'turn/end 1 aborted user',
      'turn/start 2',
      'turn/end 2 completed',
    ])
  } finally {
    await w.close()
  }
})

test('a turn that fails before its first step gives its input back and goes idle instead of retrying it', async () => {
  const w = await agentWorld(reply())
  try {
    let calls = 0
    w.ctx.on('agent/pre-step', async () => {
      calls++
      throw new Error('pre-step broke')
    })
    const sent = w.send('hi')
    await w.idle()
    await settle(40)
    assert.equal(calls, 1)
    assert.equal(w.agent.status, 'idle')
    assert.deepEqual(w.agent.inbox.nextTurn.map((message) => message.id), [sent.id])
    assert.deepEqual(shape(w.events).slice(-2), ['inbox next-turn +1', 'turn/end 1 error pre-step broke'])
    assert.equal(w.fake.sessions.length, 0)
  } finally {
    await w.close()
  }
})

test('a notice the harness sends between turns shows at the start of the next turn', async () => {
  const w = await agentWorld(reply())
  try {
    w.send('one')
    await w.idle()
    w.fake.sessions[0]!.emit({ type: 'notice', text: 'Switched to gateway B' })
    await settle()
    w.send('two')
    await w.idle()
    assert.deepEqual(texts(w.events), ['re: one', 'Switched to gateway B\n\n', 're: two'])
  } finally {
    await w.close()
  }
})

test('a steer still being prepared is withdrawn when the turn is stopped', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const w = await agentWorld(
    (session, input, mode) => {
      if (mode === 'steer') return
      session.onInterrupt = () => setTimeout(() => session.emit({ type: 'turn-end', turn: 't1', outcome: 'interrupted' }), 5)
      session.emit(
        { type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] },
        { type: 'call-start', call: 'c1' },
        { type: 'delta', call: 'c1', block: 'text', key: 'm', text: 'working' },
      )
    },
    { command: async () => (await gate, undefined) },
  )
  try {
    w.send('start')
    await settle()
    w.steer('/fixture do something')
    await settle()
    w.agent.cancel({ kind: 'user' })
    await w.idle()
    release()
    await settle(40)
    assert.deepEqual(w.fake.sessions[0]!.sent.map((entry) => entry.mode), ['turn'])
  } finally {
    await w.close()
  }
})

test('a tool result is not lost while dsh lags behind several native turns', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const w = await agentWorld((session, input) =>
    session.emit(
      { type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] },
      { type: 'call-start', call: 'c1' },
      { type: 'tool-start', call: 'c1', tool: 'tool-1', activity },
      { type: 'call-end', call: 'c1' },
      { type: 'tool-end', tool: 'tool-1', outcome: { status: 'completed', output: 'known output' } },
      { type: 'call-start', call: 'c2' },
      { type: 'delta', call: 'c2', block: 'text', key: 'm', text: 'done' },
      { type: 'call-end', call: 'c2' },
      { type: 'turn-end', turn: 't1', outcome: 'completed' },
      { type: 'turn-start', turn: 't2', origin: 'native', inputIds: [] },
      { type: 'turn-end', turn: 't2', outcome: 'completed' },
      { type: 'turn-start', turn: 't3', origin: 'native', inputIds: [] },
      { type: 'turn-end', turn: 't3', outcome: 'completed' },
    ),
  )
  try {
    // A slow listener holds dsh back while the harness runs ahead.
    w.ctx.on('agent/turn-stopping', () => gate)
    w.send('go')
    await settle(40)
    release()
    await settle(80)
    await w.idle()
    const result = w.events.find((event) => event.type === 'tool/result')
    assert.equal(JSON.stringify(result?.type === 'tool/result' ? result.data : {}).includes('known output'), true)
    assert.deepEqual(shape(w.events).filter((line) => line.startsWith('turn/')), [
      'turn/start 1',
      'turn/end 1 completed',
      'turn/start 2',
      'turn/end 2 completed',
      'turn/start 3',
      'turn/end 3 completed',
    ])
  } finally {
    await w.close()
  }
})

test('a native tool still open when the next call starts is settled as unknown, so every step closes its calls', async () => {
  const w = await agentWorld((session, input) =>
    session.emit(
      { type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] },
      { type: 'call-start', call: 'c1' },
      { type: 'tool-start', call: 'c1', tool: 'server', activity },
      { type: 'call-end', call: 'c1' },
      { type: 'call-start', call: 'c2' },
      { type: 'delta', call: 'c2', block: 'text', key: 'm', text: 'the server is up' },
      { type: 'call-end', call: 'c2' },
      { type: 'tool-end', tool: 'server', outcome: { status: 'completed' } },
      { type: 'turn-end', turn: 't1', outcome: 'completed' },
    ),
  )
  try {
    w.send('serve')
    await w.idle()
    assert.deepEqual(shape(w.events).slice(6, 14), [
      'request/header',
      'assistant 1.1 [call:native_activity]',
      'tool/call 1.1 native_activity',
      'tool/result 1.1 unknown',
      'step/end 1.1',
      'step/start 1.2',
      'assistant 1.2 ["the server is up"]',
      'step/end 1.2',
    ])
    assert.equal(w.events.filter((event) => event.type === 'tool/result').length, 1)
  } finally {
    await w.close()
  }
})

test('a failed native turn ends the dsh turn with its error', async () => {
  const w = await agentWorld((session, input) =>
    session.emit(
      { type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] },
      { type: 'call-start', call: 'c1' },
      { type: 'delta', call: 'c1', block: 'text', key: 'm', text: 'hal' },
      { type: 'turn-end', turn: 't1', outcome: 'failed', error: 'API Error: overloaded' },
    ),
  )
  try {
    w.send('hi')
    await w.idle()
    assert.deepEqual(shape(w.events).slice(-3), ['attempt 1.1', 'step/end 1.1', 'turn/end 1 error API Error: overloaded'])
    assert.equal(w.errors.length, 1)
  } finally {
    await w.close()
  }
})

test('a harness that cannot be opened fails the turn instead of hanging it', async () => {
  const w = await agentWorld(reply(), {
    open: async () => {
      throw new Error('codex is not installed')
    },
  })
  try {
    w.send('hi')
    await w.idle()
    assert.match(shape(w.events).at(-1)!, /^turn\/end 1 error codex is not installed/)
    assert.equal(w.agent.status, 'idle')
  } finally {
    await w.close()
  }
})

test('the native session closing mid-turn fails the turn; the next message opens it again', async () => {
  const w = await agentWorld((session, input) => {
    if (input.text === 'crash') {
      session.emit({ type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] })
      setTimeout(() => session.events.close(new Error('codex exited (code 1)')), 5)
      return
    }
    reply()(session, input, 'turn')
  })
  try {
    w.send('crash')
    await settle(40)
    await w.idle()
    assert.match(shape(w.events).at(-1)!, /^turn\/end 1 error codex exited/)
    w.send('again')
    await settle(40)
    await w.idle()
    assert.equal(w.fake.sessions.length, 2)
    assert.deepEqual(texts(w.events), ['re: again'])
  } finally {
    await w.close()
  }
})

test("dsh's model picks change the native model; picks of other providers are ignored", async () => {
  const w = await agentWorld(reply(), {}, { model: 'gpt-a' })
  try {
    assert.deepEqual(w.agent.model.current(), { provider: PROVIDERS.codex, model: 'gpt-a' })
    w.send('hi')
    await w.idle()
    w.agent.model.select({ provider: PROVIDERS.codex, model: 'gpt-b' })
    w.agent.model.select({ provider: 'deepseek-official', model: 'deepseek-chat' })
    await settle()
    assert.deepEqual(w.agent.model.current(), { provider: PROVIDERS.codex, model: 'gpt-b' })
    assert.deepEqual(w.selected, [{ provider: PROVIDERS.codex, model: 'gpt-b' }])
    assert.deepEqual(w.fake.sessions[0]!.applied, [{ model: 'gpt-b' }])
    assert.deepEqual(shape(w.events).filter((line) => line.startsWith('model/')), ['model/selection gpt-b'])
    const message = w.events.find((event) => event.type === 'assistant/message')
    assert.deepEqual(message?.type === 'assistant/message' && message.data.message.source, { kind: 'model', provider: PROVIDERS.codex, model: 'gpt-a' })
  } finally {
    await w.close()
  }
})

test('the native session closes after the idle period and reopens for the next message', async () => {
  const w = await agentWorld(reply(), { idleMs: 30 })
  try {
    w.send('one')
    await w.idle()
    await settle(80)
    assert.equal(w.fake.sessions[0]!.closed, true)
    w.send('two')
    await w.idle()
    assert.equal(w.fake.sessions.length, 2)
    assert.deepEqual(texts(w.events), ['re: one', 're: two'])
  } finally {
    await w.close()
  }
})

test('background work keeps the native session open past the idle period', async () => {
  const w = await agentWorld(reply(), { idleMs: 20 })
  try {
    w.send('one')
    await w.idle()
    w.fake.sessions[0]!.running = [{ id: 'job', kind: 'shell', title: 'server', background: true, stoppable: true }] as never
    await settle(80)
    assert.equal(w.fake.sessions[0]!.closed, false)
    w.fake.sessions[0]!.running = []
    await settle(60)
    assert.equal(w.fake.sessions[0]!.closed, true)
  } finally {
    await w.close()
  }
})

// ---- retries ----

const retry = (attempt: number, delayMs: number): NativeRetry => ({
  attempt,
  maxRetries: 10,
  delayMs,
  code: 'TRANSPORT',
  reason: 'connection error, no HTTP response / 连接出错，没有收到 HTTP 响应',
})

function retryEvents(events: SessionEvent[]): Record<string, unknown>[] {
  return events.flatMap((event): Record<string, unknown>[] => {
    if (event.type === 'llm/retry') {
      const { retryId, turn, step, retry, delayMs, failure, policyKey, mode } = event.data
      const maxRetries = event.data.mode === 'normal' ? event.data.maxRetries : undefined
      return [{ type: 'retry', retryId, turn, step, retry, maxRetries, delayMs, failure, policyKey, mode }]
    }
    if (event.type === 'llm/retry-started') return [{ type: 'started', ...event.data }]
    return []
  })
}

test('retries that end in a response show as one dsh retry card on the step, nothing in the reply text', async () => {
  const w = await agentWorld((session, input) => {
    session.emit({ type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] }, { type: 'retry', retry: retry(1, 20) })
    setTimeout(() => session.emit({ type: 'retry', retry: { ...retry(2, 20), status: 529, code: 'SERVER', reason: 'HTTP 529 (overloaded) / HTTP 529（服务过载）' } }), 40)
    setTimeout(
      () =>
        session.emit(
          { type: 'call-start', call: 'c1' },
          { type: 'delta', call: 'c1', block: 'text', key: 'm', text: 'hello' },
          { type: 'call-end', call: 'c1' },
          { type: 'turn-end', turn: 't1', outcome: 'completed' },
        ),
      50,
    )
  })
  try {
    w.send('hi')
    await settle(150)
    await w.idle()
    const step = w.events.find((event) => event.type === 'step/start')!.data as { turn: number; step: number }
    const card = retryEvents(w.events)
    const id = card[0]!.retryId
    assert.equal(typeof id, 'string')
    assert.deepEqual(card, [
      { type: 'retry', retryId: id, ...step, retry: 1, maxRetries: 10, delayMs: 20, policyKey: RETRY_POLICY_KEY, mode: 'normal', failure: { code: 'TRANSPORT', message: retry(1, 20).reason } },
      { type: 'started', retryId: id, ...step, retry: 1 },
      { type: 'retry', retryId: id, ...step, retry: 2, maxRetries: 10, delayMs: 20, policyKey: RETRY_POLICY_KEY, mode: 'normal', failure: { code: 'SERVER', message: 'HTTP 529 (overloaded) / HTTP 529（服务过载）', status: 529 } },
      { type: 'started', retryId: id, ...step, retry: 2 },
    ])
    assert.deepEqual(texts(w.events), ['hello'])
  } finally {
    await w.close()
  }
})

test('a turn the harness stops while a retry waits leaves it scheduled, which dsh shows as cancelled', async () => {
  const w = await agentWorld((session, input) => {
    session.emit({ type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] }, { type: 'retry', retry: retry(1, 60) })
    setTimeout(() => session.emit({ type: 'turn-end', turn: 't1', outcome: 'interrupted' }), 10)
  })
  try {
    w.send('hi')
    await w.idle()
    await settle(150)
    assert.deepEqual(retryEvents(w.events).map((event) => `${event.type} ${event.retry}`), ['retry 1'])
    assert.deepEqual(shape(w.events).slice(-1), ['turn/end 1 aborted hook'])
  } finally {
    await w.close()
  }
})

test('a retry that comes before the previous wait has run out still marks that one as made', async () => {
  const w = await agentWorld((session, input) => {
    session.emit(
      { type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] },
      { type: 'retry', retry: retry(1, 60_000) },
      { type: 'retry', retry: retry(2, 60_000) },
    )
    setTimeout(() => session.emit({ type: 'turn-end', turn: 't1', outcome: 'interrupted' }), 20)
  })
  try {
    w.send('hi')
    await w.idle()
    assert.deepEqual(retryEvents(w.events).map((event) => `${event.type} ${event.retry}`), ['retry 1', 'started 1', 'retry 2'])
  } finally {
    await w.close()
  }
})

test('a request retried after its response broke off is a failed attempt, and its retries continue the step’s one chain', async () => {
  const w = await agentWorld((session, input) =>
    session.emit(
      { type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] },
      { type: 'retry', retry: retry(1, 1) },
      { type: 'call-start', call: 'c1' },
      { type: 'delta', call: 'c1', block: 'text', key: 'm1', text: 'hel' },
      { type: 'retry', retry: retry(1, 1) },
      { type: 'call-start', call: 'c2' },
      { type: 'delta', call: 'c2', block: 'text', key: 'm2', text: 'hello' },
      { type: 'call-end', call: 'c2' },
      { type: 'turn-end', turn: 't1', outcome: 'completed' },
    ),
  )
  try {
    w.send('hi')
    await w.idle()
    const cards = retryEvents(w.events).filter((event) => event.type === 'retry')
    // dsh's log format allows one chain per step and provider, numbered without gaps.
    assert.deepEqual(cards.map((card) => [card.retryId, card.step, card.retry]), [
      [cards[0]!.retryId, 1, 1],
      [cards[0]!.retryId, 1, 2],
    ])
    assert.deepEqual(texts(w.events), ['hello'])
    assert.deepEqual(shape(w.events).filter((line) => /^(attempt|assistant|step)/.test(line)), ['step/start 1.1', 'attempt 1.1', 'assistant 1.1 ["hello"]', 'step/end 1.1'])
  } finally {
    await w.close()
  }
})

test('a failure in a later step starts a new retry card on that step', async () => {
  const w = await agentWorld((session, input) => {
    session.emit({ type: 'turn-start', turn: 't1', origin: 'user', inputIds: [input.id] }, { type: 'retry', retry: retry(1, 1) })
    setTimeout(
      () =>
        session.emit(
          { type: 'call-start', call: 'c1' },
          { type: 'tool-start', call: 'c1', tool: 'item-1', activity },
          { type: 'call-end', call: 'c1' },
          { type: 'tool-end', tool: 'item-1', outcome: { status: 'completed', output: '' } },
          { type: 'retry', retry: retry(1, 1) },
        ),
      20,
    )
    setTimeout(
      () =>
        session.emit(
          { type: 'call-start', call: 'c2' },
          { type: 'delta', call: 'c2', block: 'text', key: 'm', text: 'done' },
          { type: 'call-end', call: 'c2' },
          { type: 'turn-end', turn: 't1', outcome: 'completed' },
        ),
      60,
    )
  })
  try {
    w.send('hi')
    await settle(200)
    await w.idle()
    const cards = retryEvents(w.events).filter((event) => event.type === 'retry')
    assert.equal(cards.length, 2)
    assert.notEqual(cards[0]!.retryId, cards[1]!.retryId)
    assert.deepEqual(cards.map((card) => card.step), [1, 2])
  } finally {
    await w.close()
  }
})
