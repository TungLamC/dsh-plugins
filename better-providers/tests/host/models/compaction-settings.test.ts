import { describe, expect, it } from 'vitest'
import { compactionSettings, type ConfigEditor } from '../../../src/host/models/compaction-settings.ts'
import { stampOf } from '../../../src/host/models/context.ts'
import { WriteFailure } from '../../../src/host/models/sync.ts'

/** A configuration editor over one compaction-basic row, running unless `off`; `refuse` makes its next edit fail with that message. */
function editor(config: Record<string, unknown> | undefined, off = false) {
  const row = { options: { id: 'compaction-basic', ...config === undefined ? {} : { config } }, ...off ? {} : { fiber: {} } }
  let refusal: string | undefined
  const edits: Record<string, unknown>[] = []
  const fake: ConfigEditor = {
    entries: () => [{ options: { id: 'llm-pi-ai', config: {} } }, row],
    async edit(_entry, change) {
      const next = change(structuredClone((row.options as { config?: Record<string, unknown> }).config ?? {}), {})
      if (refusal !== undefined) {
        const message = refusal
        refusal = undefined
        throw new Error(message)
      }
      edits.push(next)
      Object.assign(row.options, { config: next })
    },
  }
  return { fake, edits, refuse(message: string) { refusal = message } }
}

const failure = (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error)

describe('compaction-basic settings', () => {
  it('reads the row\'s configuration, and nothing without the row', () => {
    expect(compactionSettings(editor({ headroomTokens: 1 }).fake).read()).toEqual({ raw: { headroomTokens: 1 } })
    expect(compactionSettings(editor(undefined).fake).read()).toEqual({ raw: {} })
    expect(compactionSettings({ entries: () => [], edit: async () => {} }).read()).toBeUndefined()
    expect(compactionSettings(undefined).read()).toBeUndefined()
  })

  it('reads a switched-off row as the defaults each agent preset runs with, and does not write it', async () => {
    const { fake, edits } = editor({ headroomTokens: 1 }, true)
    expect(compactionSettings(fake).read()).toEqual({ raw: {}, perPreset: true })
    expect(await failure(compactionSettings(fake).write(stampOf({}), current => current))).toMatchObject({ kind: 'rejected' })
    expect(edits).toEqual([])
  })

  it('writes through the editor while the configuration is the one read', async () => {
    const { fake, edits } = editor({ auto: true })
    await compactionSettings(fake).write(stampOf({ auto: true }), current => ({ ...current, headroomTokens: 2 }))
    expect(edits).toEqual([{ auto: true, headroomTokens: 2 }])
    expect(await failure(compactionSettings(fake).write(stampOf({ auto: true }), current => current))).toEqual(new WriteFailure('conflict'))
  })

  it('names a refusal as the editor words it', async () => {
    const { fake, refuse } = editor({})
    const stamp = stampOf({})
    refuse('compaction-basic: overridden by a home patch')
    expect(await failure(compactionSettings(fake).write(stamp, current => current))).toMatchObject({ kind: 'overridden' })
    refuse('BasicCompactionConfig: modelPolicies[0].thresholdRatio (2) must be a number in (0, 1]')
    expect(await failure(compactionSettings(fake).write(stamp, current => current))).toMatchObject({ kind: 'rejected', message: expect.stringContaining('thresholdRatio') })
  })
})
