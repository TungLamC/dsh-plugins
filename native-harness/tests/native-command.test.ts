import assert from 'node:assert/strict'
import { test } from 'vitest'
import { leadingNative, namesValue, nativeArgument, nativeCommand, type Choices, type NativeCommandDeps } from '../src/host/native-command.ts'
import type { HarnessSettings, ModelOption, SelectOutcome, SettingsChange } from '../src/shared/types.ts'

const text = (value: string) => [{ type: 'text' as const, text: value }]

test('a typed one-line /native message is the command, with what follows as its argument', () => {
  assert.equal(nativeArgument({ content: text('/native'), source: { kind: 'user' } }), '')
  assert.equal(nativeArgument({ content: text('  /native model fable high \n'), source: { kind: 'user-rpc' } }), 'model fable high')
  assert.equal(nativeArgument({ content: text('/NATIVE effort max') }), 'effort max')
})

test('other messages are not the command', () => {
  // Another word, a later position, more lines.
  assert.equal(nativeArgument({ content: text('/natives'), source: { kind: 'user' } }), undefined)
  assert.equal(nativeArgument({ content: text('use /native model fable'), source: { kind: 'user' } }), undefined)
  assert.equal(nativeArgument({ content: text('/native model fable\nand then fix the bug'), source: { kind: 'user' } }), undefined)
  // Attachments, and messages another producer wrote.
  const image = { type: 'image' as const, attachment: {} } as never
  assert.equal(nativeArgument({ content: [...text('/native'), image], source: { kind: 'user' } }), undefined)
  assert.equal(nativeArgument({ content: text('/native'), source: { kind: 'session-reference' } }), undefined)
  assert.equal(nativeArgument({ content: text('/native'), source: { kind: 'agent-message', form: 'relay' } }), undefined)
  assert.equal(nativeArgument({ content: [], source: { kind: 'user' } }), undefined)
})

test('the /native lines a text leads with are split from what follows', () => {
  assert.deepEqual(leadingNative('/native model fable high\n/native mode plan\ncheck the release\nthen report'), {
    setup: ['model fable high', 'mode plan'],
    rest: 'check the release\nthen report',
  })
  // Blank lines before and between the lines are skipped; a bare line has an empty argument.
  assert.deepEqual(leadingNative('\n  /NATIVE effort max \r\n\n/native\n\n/review the totals\n'), { setup: ['effort max', ''], rest: '/review the totals' })
  // Only the lines on top count: a later one is the text's own.
  assert.deepEqual(leadingNative('check the release\n/native model fable'), { setup: [], rest: 'check the release\n/native model fable' })
  assert.deepEqual(leadingNative('/natives model fable'), { setup: [], rest: '/natives model fable' })
  assert.deepEqual(leadingNative('/native model fable'), { setup: ['model fable'], rest: '' })
  assert.deepEqual(leadingNative(''), { setup: [], rest: '' })
})

const models: ModelOption[] = [
  { id: 'opus', name: 'Opus 5', efforts: [{ id: 'high', name: 'High' }, { id: 'xhigh', name: 'Extra high' }], image: true },
  { id: 'fable', name: 'Fable 5.2', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high', image: true },
  { id: 'plain', name: 'plain', efforts: [], image: false },
]
const modes = [{ id: 'default', name: 'Ask' }, { id: 'auto', name: 'Auto' }, { id: 'plan', name: 'Plan' }]

function world(settings: HarnessSettings = { model: 'opus', effort: 'xhigh', mode: 'auto' }, options: { catalog?: boolean; outcome?: (change: SettingsChange) => SelectOutcome } = {}) {
  const state = { settings: { ...settings }, picked: [] as SettingsChange[], offered: [] as Choices[] }
  const deps: NativeCommandDeps = {
    offer: (choices) => void state.offered.push(choices),
    harness: 'claude-code',
    view: async () => ({ settings: state.settings, ...(options.catalog === false ? {} : { models, modes }) }),
    select: async (change) => {
      state.picked.push(change)
      if (options.outcome) return options.outcome(change)
      state.settings = { ...state.settings, ...(change as HarnessSettings) }
      return { settings: state.settings, result: { status: 'applied' } }
    },
  }
  return { deps, state }
}

test('without an argument it shows what the session runs with and what it can switch to', async () => {
  const { deps, state } = world()
  for (const argument of ['', 'status']) {
    const result = await nativeCommand(argument, deps)
    assert.equal(result.kind, 'success')
    const lines = result.text.split('\n')
    assert.equal(lines[0], 'Claude Code · model opus · effort xhigh · mode auto')
    assert.match(lines[1]!, /opus, fable, plain$/)
    assert.match(lines[2]!, /high, xhigh$/)
    assert.match(lines[3]!, /default, auto, plan$/)
    assert.match(lines[4]!, /\/native model <id> \[effort\]/)
  }
  assert.deepEqual(state.picked, [])
})

test('model without an id lists the models and marks the current one', async () => {
  const { deps } = world()
  const result = await nativeCommand('model', deps)
  assert.equal(result.kind, 'success')
  const lines = result.text.split('\n')
  assert.equal(lines[1], '* opus — Opus 5 (efforts: high, xhigh)')
  assert.equal(lines[2], '  fable — Fable 5.2 (efforts: low, high)')
  assert.equal(lines[3], '  plain')
})

test('model switches the model, and the effort when one is named', async () => {
  const { deps, state } = world()
  assert.deepEqual(await nativeCommand('model fable', deps), { kind: 'success', text: 'model fable · effort xhigh · mode auto' })
  assert.deepEqual(await nativeCommand('model opus high', deps), { kind: 'success', text: 'model opus · effort high · mode auto' })
  assert.deepEqual(state.picked, [{ model: 'fable' }, { model: 'opus', effort: 'high' }])
})

test('ids and names match without regard to case, one word each', async () => {
  const { deps, state } = world()
  await nativeCommand('model FABLE High', deps)
  assert.deepEqual(state.picked, [{ model: 'fable', effort: 'high' }])
  // The second word is the effort, so a name of two words cannot be typed: the id is.
  const result = await nativeCommand('model Fable 5.2', deps)
  assert.equal(result.kind, 'error')
  assert.match(result.text, /^fable has no effort 5\.2/)
  assert.equal(state.picked.length, 1)
})

test('an unknown model or an effort the model lacks is an error that lists what is offered', async () => {
  const { deps, state } = world()
  const model = await nativeCommand('model nope', deps)
  assert.equal(model.kind, 'error')
  assert.match(model.text, /^Unknown model nope \(available: opus, fable, plain\)/)
  const effort = await nativeCommand('model fable xhigh', deps)
  assert.equal(effort.kind, 'error')
  assert.match(effort.text, /^fable has no effort xhigh \(available: low, high\)/)
  assert.deepEqual(state.picked, [])
})

test('effort shows or switches the effort of the current model', async () => {
  const { deps, state } = world()
  assert.match((await nativeCommand('effort', deps)).text, /^effort xhigh \(available: high, xhigh\)/)
  assert.deepEqual(await nativeCommand('effort high', deps), { kind: 'success', text: 'model opus · effort high · mode auto' })
  const unknown = await nativeCommand('effort low', deps)
  assert.equal(unknown.kind, 'error')
  assert.match(unknown.text, /^opus has no effort low \(available: high, xhigh\)/)
  assert.deepEqual(state.picked, [{ effort: 'high' }])
})

test('mode shows or switches the native permission mode by its own id', async () => {
  const { deps, state } = world()
  assert.match((await nativeCommand('mode', deps)).text, /^mode auto \(available: default, auto, plan\)/)
  assert.deepEqual(await nativeCommand('mode plan', deps), { kind: 'success', text: 'model opus · effort xhigh · mode plan' })
  assert.equal((await nativeCommand('mode danger-full-access', deps)).kind, 'error')
  assert.deepEqual(state.picked, [{ mode: 'plan' }])
})

test('without a catalog the pick goes to the harness as typed', async () => {
  const { deps, state } = world({ model: 'opus' }, { catalog: false })
  assert.equal((await nativeCommand('model anything max', deps)).kind, 'success')
  assert.deepEqual(state.picked, [{ model: 'anything', effort: 'max' }])
  assert.equal((await nativeCommand('model', deps)).kind, 'error')
})

test('a switch the harness defers or refuses says so', async () => {
  const deferred = world(undefined, { outcome: (change) => ({ settings: { model: change.model ?? 'opus' }, result: { status: 'next-turn' } }) })
  const later = await nativeCommand('model fable', deferred.deps)
  assert.equal(later.kind, 'success')
  assert.match(later.text, /^model fable \(from the next turn/)
  const refused = world(undefined, { outcome: () => ({ settings: { model: 'opus' }, result: { status: 'rejected', detail: 'The harness said no' } }) })
  assert.deepEqual(await nativeCommand('model fable', refused.deps), { kind: 'error', text: 'The harness said no' })
})

test('an unknown word is an error with the usage', async () => {
  const { deps } = world()
  const result = await nativeCommand('endpoint a', deps)
  assert.equal(result.kind, 'error')
  assert.match(result.text, /^Unknown \/native endpoint/)
  assert.match(result.text, /\/native model <id> \[effort\]/)
})

test('the bare command also offers which setting to change, and status does not', async () => {
  const quiet = world()
  await nativeCommand('status', quiet.deps)
  assert.equal(quiet.state.offered.length, 0)
  const { deps, state } = world()
  await nativeCommand('', deps)
  const [choices] = state.offered
  assert.equal(choices!.header, 'Claude Code · Settings 设置')
  assert.deepEqual(choices!.options, [
    { label: 'model', description: 'Model 模型 · opus' },
    { label: 'effort', description: 'Effort 推理等级 · xhigh' },
    { label: 'mode', description: 'Mode 权限模式 · auto' },
  ])
  // A pick names the line that lists that setting, which offers its own choices.
  assert.equal(choices!.argument('mode'), 'mode')
  assert.equal(choices!.argument('fast'), undefined)
  assert.equal(namesValue(choices!.argument('mode')!), false)
  assert.deepEqual(state.picked, [])
})

test('a setting the session cannot change is not offered', async () => {
  // The current model has no efforts.
  const plain = world({ model: 'plain', mode: 'auto' })
  await nativeCommand('', plain.deps)
  assert.deepEqual(plain.state.offered[0]!.options.map((option) => option.label), ['model', 'mode'])
  // No catalog: nothing to choose from.
  const blind = world(undefined, { catalog: false })
  for (const argument of ['', 'model', 'effort', 'mode']) await nativeCommand(argument, blind.deps)
  assert.deepEqual(blind.state.offered, [])
})

test('a line that names no value offers the values, the current one marked', async () => {
  const { deps, state } = world()
  await nativeCommand('model', deps)
  await nativeCommand('effort', deps)
  await nativeCommand('mode', deps)
  const [model, effort, mode] = state.offered
  assert.equal(model!.header, 'Claude Code · Model 模型')
  assert.deepEqual(model!.options, [
    { label: 'opus', description: 'Opus 5 · current 当前' },
    { label: 'fable', description: 'Fable 5.2' },
    { label: 'plain' },
  ])
  assert.deepEqual(effort!.options, [
    { label: 'high', description: 'High' },
    { label: 'xhigh', description: 'Extra high · current 当前' },
  ])
  assert.deepEqual(mode!.options, [
    { label: 'default', description: 'Ask' },
    { label: 'auto', description: 'Auto · current 当前' },
    { label: 'plan', description: 'Plan' },
  ])
  // A pick names the line that switches to it.
  assert.equal(model!.argument('fable'), 'model fable')
  assert.equal(effort!.argument('high'), 'effort high')
  assert.equal(mode!.argument('plan'), 'mode plan')
  assert.equal(model!.argument('Fable 5.2'), undefined)
  assert.equal(namesValue('model fable'), true)
  // The reply is the same list in text.
  assert.deepEqual(state.picked, [])
})

test('a line that names a value offers nothing', async () => {
  const { deps, state } = world()
  await nativeCommand('model fable high', deps)
  await nativeCommand('effort high', deps)
  await nativeCommand('mode plan', deps)
  assert.deepEqual(state.offered, [])
  assert.equal(state.picked.length, 3)
})
