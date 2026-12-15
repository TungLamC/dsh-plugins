/** The session store over a storage domain: one row per dsh session, and checkpoints found by message across rows. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { emptyRecord, openSessionStore } from '../src/host/store.ts'

/** A storage domain whose one table lives in a Map, as dsh's domains hold their tables in memory. */
function domains() {
  const rows = new Map<string, unknown>()
  const table = {
    get: (key: string) => rows.get(key),
    put: async (key: string, value: unknown) => void rows.set(key, value),
    entries: () => rows.entries(),
  }
  return { rows, facility: { open: async () => ({ table: () => table, close: async () => {} }) } as never }
}

const cut = (id: string, at: string) => ({ ref: { harness: 'codex' as const, id }, at })

test('a checkpoint is found by the message it closed on, whichever session recorded it', async () => {
  const { facility } = domains()
  const store = openSessionStore(facility)
  await store.update('session-a', () => ({ ...emptyRecord('codex'), checkpoints: [{ seq: 3, cut: cut('thread-a', 't1'), message: 'message-a' }] }))
  await store.update('session-b', () => ({
    ...emptyRecord('codex'),
    checkpoints: [
      // Written before checkpoints kept their message: found through the parent only.
      { seq: 3, cut: cut('thread-b', 't1') },
      { seq: 9, cut: cut('thread-b', 't2'), message: 'message-b' },
    ],
  }))
  assert.deepEqual(await store.checkpointOf('message-b'), { seq: 9, cut: cut('thread-b', 't2'), message: 'message-b' })
  assert.deepEqual(await store.checkpointOf('message-a'), { seq: 3, cut: cut('thread-a', 't1'), message: 'message-a' })
  assert.equal(await store.checkpointOf('message-of-no-checkpoint'), undefined)
  await store.close()
})
