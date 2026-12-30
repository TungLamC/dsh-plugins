/** What the mode menu offers and how it names a mode, for the rosters dsh's Host answers with. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { presetDisplayText } from '@deepseek-ai/dsh-agent-preset-registry/display'
import type { AgentPresetRoster } from '@deepseek-ai/dsh-agent-preset-registry/types'
import { createModes } from '../src/client/modes.ts'
import { settle } from './agent-support.ts'

const NATIVE = { id: 'claude-code-native', name: 'Claude Code', description: 'Local.', isDefault: false }
/** The Web profile as shipped: Agent Mode is the default, Legacy is off, Minimal is hidden, Creator is gone. */
const SHIPPED: AgentPresetRoster = {
  presets: [{ id: 'ptc', isDefault: true }, { id: 'chat', isDefault: false }, NATIVE],
  legacyEnabled: false,
  legacyIds: ['standard', 'cordis'],
  unavailable: { standard: { id: 'standard' }, minimal: { id: 'minimal' }, cordis: { id: 'standard' } },
}

type Selected = { ok: true; value: string } | { ok: false; error: { code: string; message: string } }

/** A page with this roster; `form: false` is a page whose settings service has not come up. */
async function page(
  roster: AgentPresetRoster,
  options: { chatEnabled?: boolean; form?: false; blank?: string; select?: (id: string) => Promise<Selected> } = {},
) {
  let current = roster
  let value: { chatEnabled?: boolean } = { ...(options.chatEnabled === undefined ? {} : { chatEnabled: options.chatEnabled }) }
  const formListeners = new Set<() => void>()
  const remoteListeners: ((ns: string) => void)[] = []
  const started: string[] = []
  let provide: (() => void) | undefined
  const configForms = {
    get(entry: string) {
      assert.equal(entry, 'ui-agent-preset')
      return {
        getSnapshot: () => ({ value }),
        subscribe(listener: () => void) {
          formListeners.add(listener)
          return () => formListeners.delete(listener)
        },
      }
    },
  }
  const effect = (run: () => unknown) => void run()
  const ctx = {
    remote: {
      agentPresets: {
        list: async () => ({ ok: true, value: current }),
        select: (_session: string, id: string) => options.select?.(id) ?? Promise.resolve({ ok: true, value: id }),
      },
      $on(event: string, listener: (ns: string) => void) {
        assert.equal(event, 'settings/document-updated')
        remoteListeners.push(listener)
        return () => {}
      },
    },
    sessions: {
      list: { getSnapshot: () => ({ byId: options.blank ? { s: { blank: true, projectionValues: { agentPreset: options.blank } } } : {} }) },
    },
    // dsh's dictionary, reduced to its keys.
    locale: { bind: () => (key: string) => key },
    on: () => {},
    effect,
    inject(names: string[], callback: (scope: unknown) => void) {
      assert.deepEqual(names, ['configForms'])
      provide = () => callback({ configForms, effect })
      if (options.form !== false) provide()
    },
  }
  const modes = createModes(ctx as unknown as Context, (id) => started.push(id))
  modes.load()
  await settle()
  return {
    modes,
    started,
    ids: () => modes.getSnapshot().options.map((option) => option.id),
    provideForms: () => provide!(),
    setChat(enabled: boolean) {
      value = { chatEnabled: enabled }
      for (const listener of formListeners) listener()
    },
    async update(next: AgentPresetRoster) {
      current = next
      for (const listener of remoteListeners) listener('agent-preset-registry')
      await settle()
    },
  }
}

test('every mode is named and described as dsh names it', async () => {
  const rows = [
    ...['standard', 'chat', 'ptc', 'minimal'].map((id) => ({ id, isDefault: false })),
    // A declaration that names itself owns its copy, even under a built-in id.
    { id: 'ptc', name: 'My agent', isDefault: false },
    { id: 'cordis', name: 'My creator', description: 'Mine.', isDefault: false },
    { id: 'unnamed', isDefault: false },
    NATIVE,
  ]
  const { modes } = await page({ presets: rows }, { chatEnabled: true })
  assert.deepEqual(
    modes.getSnapshot().options.map(({ name, description }) => ({ name, ...(description ? { description } : {}) })),
    rows.map((row) => presetDisplayText(row, (key) => key)),
  )
  assert.equal(modes.getSnapshot().options[2]!.name, 'presetAgentName')
})

test('the menu follows the Host’s roster: Agent Mode is offered, hidden and switched-off modes are not', async () => {
  const { modes, ids, update } = await page(SHIPPED)
  assert.deepEqual(ids(), ['ptc', 'claude-code-native'])
  assert.equal(modes.getSnapshot().fallback, 'ptc')
  // The Legacy switch is a setting of the registry: the roster is read again and lists it.
  await update({ ...SHIPPED, presets: [...SHIPPED.presets, { id: 'standard', isDefault: false }], legacyEnabled: true })
  assert.deepEqual(ids(), ['ptc', 'claude-code-native', 'standard'])
})

test('a mode that failed to load is not offered', async () => {
  const { ids } = await page({ presets: [{ id: 'ptc', isDefault: true }, { ...NATIVE, broken: 'no such plugin' }] })
  assert.deepEqual(ids(), ['ptc'])
})

test('Chat is offered when it is the default or its setting is on, and follows the setting', async () => {
  const off = await page(SHIPPED, { chatEnabled: false })
  assert.deepEqual(off.ids(), ['ptc', 'claude-code-native'])
  off.setChat(true)
  assert.deepEqual(off.ids(), ['ptc', 'chat', 'claude-code-native'])
  off.setChat(false)
  assert.deepEqual(off.ids(), ['ptc', 'claude-code-native'])

  const asDefault = await page({ presets: [{ id: 'chat', isDefault: true }, NATIVE] }, { chatEnabled: false })
  assert.deepEqual(asDefault.ids(), ['chat', 'claude-code-native'])
  // A profile's own preset under the id is not dsh's Chat.
  const own = await page({ presets: [{ id: 'chat', name: 'Team chat', isDefault: false }] }, { chatEnabled: false })
  assert.deepEqual(own.ids(), ['chat'])
})

test('the Chat setting counts once the settings service is there, even when it comes later', async () => {
  const late = await page(SHIPPED, { chatEnabled: true, form: false })
  assert.deepEqual(late.ids(), ['ptc', 'claude-code-native'])
  late.provideForms()
  assert.deepEqual(late.ids(), ['ptc', 'chat', 'claude-code-native'])
})

test('a session on a mode the menu does not offer still shows that mode’s name', async () => {
  const { modes } = await page(SHIPPED)
  assert.equal(modes.display('minimal').name, 'presetMinimalName')
  assert.equal(modes.display('standard').name, 'presetStandardName')
  // Creator sessions run as Legacy, and the Host says so.
  assert.equal(modes.display('cordis').name, 'presetStandardName')
  assert.equal(modes.display('chat').name, 'presetChatName')
  assert.deepEqual(modes.display('claude-code-native'), { id: 'claude-code-native', name: 'Claude Code', description: 'Local.', harness: 'claude-code' })
  assert.deepEqual(modes.display('removed'), { id: 'removed', name: 'removed' })
  assert.equal(modes.display('constructor').name, 'constructor')
})

test('without a default on the Host no mode is passed off as one', async () => {
  const { modes } = await page({ presets: [{ id: 'ptc', isDefault: false }, NATIVE] })
  assert.equal(modes.getSnapshot().fallback, '')
})

test('a staged pick is dropped when its mode is switched off', async () => {
  const chat = await page(SHIPPED, { chatEnabled: true })
  await chat.modes.choose(undefined, 'chat')
  assert.equal(chat.modes.getSnapshot().staged, 'chat')
  chat.setChat(false)
  assert.equal(chat.modes.getSnapshot().staged, undefined)

  const legacy = await page({ ...SHIPPED, legacyEnabled: true })
  await legacy.modes.choose(undefined, 'standard')
  await legacy.update(SHIPPED)
  assert.equal(legacy.modes.getSnapshot().staged, undefined)

  const native = await page(SHIPPED)
  await native.modes.choose(undefined, 'claude-code-native')
  await native.update(SHIPPED)
  assert.equal(native.modes.getSnapshot().staged, 'claude-code-native')
})

test('a refused switch says why, whether it was picked or staged', async () => {
  const locked: Selected = { ok: false, error: { code: 'agent-preset/locked', message: 'This session has already started' } }
  const refused = await page(SHIPPED, { blank: 'standard', select: async () => locked })
  assert.equal(await refused.modes.choose('s', 'ptc'), 'This session has already started')

  for (const select of [async () => locked, () => Promise.reject(new Error('This session has already started'))]) {
    const staged = await page(SHIPPED, { blank: 'standard', select })
    await staged.modes.choose(undefined, 'ptc')
    staged.modes.settle('s')
    await settle()
    assert.equal(staged.modes.getSnapshot().error, 'This session has already started')
  }
})

test('a mode of another engine opens a session of its own', async () => {
  const { modes, started } = await page(SHIPPED, { blank: 'ptc' })
  await modes.choose('s', 'claude-code-native')
  assert.deepEqual(started, ['claude-code-native'])
})
