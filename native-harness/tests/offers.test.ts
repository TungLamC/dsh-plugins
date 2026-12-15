import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AskUserQuestionAnswer, AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions'
import type { Choices } from '../src/host/native-command.ts'
import { Offers } from '../src/host/offers.ts'

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

const modes: Choices = {
  header: 'Claude Code · Mode 权限模式',
  question: 'Which permission mode? / 用哪个权限模式？',
  options: [{ label: 'default', description: 'Ask' }, { label: 'plan' }],
  argument: (label) => (label === 'default' || label === 'plan' ? `mode ${label}` : undefined),
}

function world(options: { timeoutMs?: number } = {}) {
  const asked: { request: AskUserQuestionRequest; answer: PromiseWithResolvers<AskUserQuestionAnswer> }[] = []
  const ran: [Agent, string][] = []
  const logged: string[] = []
  const lifetime = new AbortController()
  const state = { live: true }
  const offers = new Offers({
    questions: {
      ask: (request) => {
        const answer = Promise.withResolvers<AskUserQuestionAnswer>()
        // dsh rejects a withdrawn question with this code.
        request.signal?.addEventListener('abort', () => answer.reject(Object.assign(new Error('aborted'), { code: 'ASK_ABORTED' })), { once: true })
        asked.push({ request, answer })
        return answer.promise
      },
    },
    live: () => state.live,
    run: async (agent, argument) => void ran.push([agent, argument]),
    signal: lifetime.signal,
    log: (message) => void logged.push(message),
    ...options,
  })
  const picked = (label: string): AskUserQuestionAnswer => ({ answers: [{ id: 'pick', selected: [label] }] })
  return { offers, asked, ran, logged, lifetime, state, picked }
}

const agent = { id: 'session-a' } as Agent

test('a card asks one question with the choices, and a pick runs the line it names', async () => {
  const w = world()
  w.offers.offer(agent, modes)
  const [{ request, answer }] = w.asked as [(typeof w.asked)[number]]
  assert.equal(request.agent, agent)
  assert.deepEqual(request.questions, [
    { id: 'pick', header: modes.header, question: modes.question, options: modes.options },
  ])
  assert.deepEqual(w.ran, [])
  answer.resolve(w.picked('plan'))
  await tick()
  assert.deepEqual(w.ran, [[agent, 'mode plan']])
  assert.deepEqual(w.logged, [])
})

test('an answer that is none of the options runs nothing', async () => {
  const w = world()
  w.offers.offer(agent, modes)
  w.asked[0]!.answer.resolve({ answers: [{ id: 'pick', selected: [], custom: 'whatever is safest' }] })
  await tick()
  w.offers.offer(agent, modes)
  w.asked[1]!.answer.resolve(w.picked('yolo'))
  await tick()
  assert.deepEqual(w.ran, [])
  assert.deepEqual(w.logged, [])
})

test('a newer card withdraws the one before it in the same session only', async () => {
  const w = world()
  const other = { id: 'session-b' } as Agent
  w.offers.offer(agent, modes)
  w.offers.offer(other, modes)
  w.offers.offer(agent, modes)
  assert.equal(w.asked[0]!.request.signal?.aborted, true)
  assert.equal(w.asked[1]!.request.signal?.aborted, false)
  assert.equal(w.asked[2]!.request.signal?.aborted, false)
  await tick()
  w.asked[2]!.answer.resolve(w.picked('default'))
  await tick()
  assert.deepEqual(w.ran, [[agent, 'mode default']])
  assert.deepEqual(w.logged, [])
})

test('a card nobody answers is withdrawn after a while, and all cards end with the plugin', async () => {
  const w = world({ timeoutMs: 20 })
  w.offers.offer(agent, modes)
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(w.asked[0]!.request.signal?.aborted, true)
  const patient = world()
  patient.offers.offer(agent, modes)
  patient.lifetime.abort()
  assert.equal(patient.asked[0]!.request.signal?.aborted, true)
  await tick()
  assert.deepEqual([...w.ran, ...patient.ran], [])
  assert.deepEqual([...w.logged, ...patient.logged], [])
})

test('a pick for an agent that is no longer the live one runs nothing', async () => {
  const w = world()
  w.offers.offer(agent, modes)
  w.state.live = false
  w.asked[0]!.answer.resolve(w.picked('plan'))
  await tick()
  assert.deepEqual(w.ran, [])
})

test('a closed card and a client-less host are quiet; any other failure is logged', async () => {
  const w = world()
  for (const code of ['ASK_CANCELLED', 'NO_PROVIDER']) {
    w.offers.offer(agent, modes)
    w.asked.at(-1)!.answer.reject(Object.assign(new Error(code), { code }))
    await tick()
  }
  assert.deepEqual(w.logged, [])
  w.offers.offer(agent, modes)
  w.asked.at(-1)!.answer.reject(new Error('the answerer broke'))
  await tick()
  assert.deepEqual(w.logged, ['choices card: the answerer broke'])
  assert.deepEqual(w.ran, [])
})
