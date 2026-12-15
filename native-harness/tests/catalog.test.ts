import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Catalogs } from '../src/host/catalog.ts'
import { FakeHarness } from '../src/host/harness/fake.ts'

test('a context window the harness learned before any turn reaches the hidden provider', () => {
  const fake = Object.assign(new FakeHarness('claude-code', { models: [], modes: [], commands: [] }), {
    contextWindow: (model: string) => (model === 'opus' ? 1_000_000 : undefined),
  })
  const catalogs = new Catalogs(() => fake)
  assert.equal(catalogs.model('claude-code', 'opus').contextWindow, 1_000_000)
  assert.equal(catalogs.model('claude-code', 'sonnet').contextWindow, undefined)
  catalogs.noteWindow('claude-code', 'sonnet', 200_000)
  assert.equal(catalogs.model('claude-code', 'sonnet').contextWindow, 200_000)
})

test("the harness's compact is left to the Host command of that name in the menu, and still resolves when typed", async () => {
  const signal = new AbortController().signal
  const fake = new FakeHarness('claude-code', {
    models: [],
    modes: [],
    commands: [
      { name: 'compact', description: 'Compact the conversation', kind: 'command' },
      { name: 'review', description: 'Review a pull request', kind: 'command' },
    ],
  })
  const catalogs = new Catalogs(() => fake)
  assert.deepEqual((await catalogs.entries('claude-code', '/repo', signal)).map((entry) => entry.token), ['review'])
  assert.equal((await catalogs.resolve('claude-code', '/repo', 'compact', signal))?.name, 'compact')
})

test('a skill that shares the name keeps its own row', async () => {
  const signal = new AbortController().signal
  const fake = new FakeHarness('claude-code', {
    models: [],
    modes: [],
    commands: [
      { name: 'compact', description: 'Compact the conversation', kind: 'command' },
      { name: 'compact', description: 'Compact a design note', kind: 'skill', path: '/skills/compact/SKILL.md' },
    ],
  })
  const catalogs = new Catalogs(() => fake)
  // Both carry a suffixed token, so neither is the bare `compact` the Host command covers.
  const tokens = (await catalogs.entries('claude-code', '/repo', signal)).map((entry) => entry.token)
  assert.equal(tokens.length, 2)
  assert.ok(tokens.every((token) => token.startsWith('compact-')))
})
