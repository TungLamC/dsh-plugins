import assert from 'node:assert/strict'
import { test } from 'vitest'
import { mirrorPreset, modeOfArgument, permissionCommand, presetOfMode, type PermissionCommandDeps } from '../src/host/permissions.ts'
import type { HarnessId, SelectOutcome } from '../src/shared/types.ts'

const claudeModes = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'].map((id) => ({ id, name: id }))

test('only the no-prompt mode of a harness stands for full access', () => {
  assert.equal(presetOfMode('claude-code', 'bypassPermissions'), 'danger-full-access')
  assert.equal(presetOfMode('codex', 'full-access'), 'danger-full-access')
  for (const mode of ['default', 'acceptEdits', 'plan', 'auto', undefined]) assert.equal(presetOfMode('claude-code', mode), 'workspace-write')
  for (const mode of ['read-only', 'auto', 'auto-review']) assert.equal(presetOfMode('codex', mode), 'workspace-write')
  // Another harness's id is just an unknown mode here.
  assert.equal(presetOfMode('codex', 'bypassPermissions'), 'workspace-write')
  assert.equal(presetOfMode('antigravity', 'anything'), 'workspace-write')
  assert.equal(presetOfMode('antigravity', 'skip-permissions'), 'danger-full-access')
})

test('a dsh preset name picks the nearest native mode', () => {
  assert.equal(modeOfArgument('claude-code', 'danger-full-access'), 'bypassPermissions')
  assert.equal(modeOfArgument('claude-code', 'workspace-write'), 'default')
  assert.equal(modeOfArgument('claude-code', 'auto'), 'auto')
  assert.equal(modeOfArgument('codex', 'danger-full-access'), 'full-access')
  assert.equal(modeOfArgument('codex', 'workspace-write'), 'auto')
})

test("dsh's Auto wins over Codex's own auto, and other arguments are native ids as they are", () => {
  assert.equal(modeOfArgument('codex', 'auto'), 'auto-review')
  assert.equal(modeOfArgument('codex', 'read-only'), 'read-only')
  assert.equal(modeOfArgument('claude-code', 'plan'), 'plan')
})

test("Antigravity's full access is the Adapter's own skip-permissions mode", () => {
  assert.equal(modeOfArgument('antigravity', 'workspace-write'), 'default')
  assert.equal(modeOfArgument('antigravity', 'auto'), 'auto')
  assert.equal(modeOfArgument('antigravity', 'danger-full-access'), 'skip-permissions')
})

test('every mapped preset comes back as itself or the workspace preset', () => {
  for (const harness of ['claude-code', 'codex', 'antigravity'] as HarnessId[]) {
    assert.equal(presetOfMode(harness, modeOfArgument(harness, 'danger-full-access')), 'danger-full-access')
    assert.equal(presetOfMode(harness, modeOfArgument(harness, 'workspace-write')), 'workspace-write')
    assert.equal(presetOfMode(harness, modeOfArgument(harness, 'auto')), 'workspace-write')
  }
})

function presets(current: string, known = ['workspace-write', 'danger-full-access', 'auto']) {
  const state = { current, sets: [] as string[], logs: [] as string[] }
  const port = {
    current: () => state.current,
    set: (name: string) => {
      if (!known.includes(name)) throw new Error(`permission: unknown preset "${name}"`)
      state.sets.push(name)
      state.current = name
    },
  }
  return { state, port, log: (message: string) => void state.logs.push(message) }
}

test("dsh's preset follows the native mode and is written only when it differs", () => {
  const { state, port, log } = presets('workspace-write')
  mirrorPreset('claude-code', 'bypassPermissions', port, log)
  mirrorPreset('claude-code', 'bypassPermissions', port, log)
  assert.deepEqual(state.sets, ['danger-full-access'])
  mirrorPreset('claude-code', 'plan', port, log)
  assert.deepEqual(state.sets, ['danger-full-access', 'workspace-write'])
  assert.deepEqual(state.logs, [])
})

test("dsh's Auto and a custom knob mix give way to the mirrored preset", () => {
  for (const current of ['auto', 'custom']) {
    const { state, port, log } = presets(current)
    mirrorPreset('claude-code', 'auto', port, log)
    assert.equal(state.current, 'workspace-write')
  }
})

test('a deployment without the preset keeps what it has', () => {
  const { state, port, log } = presets('workspace-write', ['workspace-write'])
  mirrorPreset('codex', 'full-access', port, log)
  assert.equal(state.current, 'workspace-write')
  assert.equal(state.logs.length, 1)
  assert.match(state.logs[0]!, /danger-full-access/)
})

function command(harness: HarnessId, mode: string, outcome?: (mode: string) => SelectOutcome) {
  const picked: string[] = []
  const state = { mode, offered: 0 }
  const deps: PermissionCommandDeps = {
    harness,
    offer: () => void state.offered++,
    state: async () => ({ mode: state.mode, modes: claudeModes }),
    select: async (next) => {
      picked.push(next)
      if (outcome) return outcome(next)
      state.mode = next
      return { settings: { mode: next }, result: { status: 'applied' } }
    },
  }
  return { deps, picked, state }
}

test('without an argument the command reports the mode and what is offered', async () => {
  const { deps, picked } = command('claude-code', 'auto')
  const result = await permissionCommand('  ', deps)
  assert.equal(result.kind, 'success')
  assert.match(result.text, /^mode auto \(available: default, acceptEdits, plan, auto, bypassPermissions\)/)
  assert.deepEqual(picked, [])
})

test('only the command without an argument offers the modes as a card', async () => {
  const { deps, state } = command('claude-code', 'auto')
  await permissionCommand('plan', deps)
  await permissionCommand('no-such-mode', deps)
  assert.equal(state.offered, 0)
  await permissionCommand('', deps)
  assert.equal(state.offered, 1)
})

test('a preset name from a generic client switches the native mode', async () => {
  const { deps, picked } = command('claude-code', 'auto')
  const result = await permissionCommand(' danger-full-access ', deps)
  assert.deepEqual(picked, ['bypassPermissions'])
  assert.equal(result.kind, 'success')
  assert.match(result.text, /^mode bypassPermissions /)
})

test('a native mode id switches to that mode', async () => {
  const { deps, picked } = command('claude-code', 'auto')
  assert.equal((await permissionCommand('plan', deps)).kind, 'success')
  assert.deepEqual(picked, ['plan'])
})

test('a switch the harness defers says so', async () => {
  const { deps } = command('claude-code', 'auto', (mode) => ({ settings: { mode }, result: { status: 'next-turn' } }))
  const result = await permissionCommand('danger-full-access', deps)
  assert.equal(result.kind, 'success')
  assert.match(result.text, /^mode bypassPermissions from the next turn/)
})

test('an unknown mode is an error that lists what is offered', async () => {
  const { deps } = command('claude-code', 'auto', (mode) => ({
    settings: { mode: 'auto' },
    result: { status: 'unsupported', detail: `Unknown mode ${mode}` },
  }))
  const result = await permissionCommand('nope', deps)
  assert.equal(result.kind, 'error')
  assert.match(result.text, /^Unknown mode nope \(available: default, acceptEdits, plan, auto, bypassPermissions\)/)
})
