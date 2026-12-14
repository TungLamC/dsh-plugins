import { describe, expect, it } from 'vitest'
import { COMPACTION_DEFAULTS, compactionPlan } from '../../src/shared/compaction.ts'

const defaults = { thresholdRatio: COMPACTION_DEFAULTS.thresholdRatio, headroomTokens: COMPACTION_DEFAULTS.headroomTokens, retain: { ratio: COMPACTION_DEFAULTS.retainRatio } }

describe('compaction plan', () => {
  it('compacts where compaction-basic does with its defaults and no output cap', () => {
    expect(compactionPlan({ ...defaults, contextWindow: 272_000, reservedOutput: 0 })).toEqual({ ok: true, trigger: 206_464, outputRoom: 65_536, retained: 43_520 })
    expect(compactionPlan({ ...defaults, contextWindow: 500_000, reservedOutput: 0 })).toMatchObject({ ok: true, trigger: 400_000, outputRoom: 100_000 })
    expect(compactionPlan({ ...defaults, contextWindow: 872_000, reservedOutput: 0 })).toMatchObject({ ok: true, trigger: 697_600, outputRoom: 174_400 })
  })

  it('takes the reserved output cap and the headroom off the window', () => {
    expect(compactionPlan({ ...defaults, contextWindow: 272_000, reservedOutput: 128_000 })).toMatchObject({ ok: true, trigger: 78_464 })
    expect(compactionPlan({ ...defaults, contextWindow: 272_000, reservedOutput: 0, headroomTokens: 32_768 })).toMatchObject({ trigger: 217_600, outputRoom: 54_400 })
    expect(compactionPlan({ ...defaults, contextWindow: 272_000, reservedOutput: 0, headroomTokens: 32_768, thresholdRatio: 0.9 })).toMatchObject({ trigger: 239_232, outputRoom: 32_768 })
  })

  it('keeps a number of tokens when the retention is one', () => {
    expect(compactionPlan({ ...defaults, contextWindow: 272_000, reservedOutput: 0, retain: { tokens: 10_000 } })).toMatchObject({ ok: true, retained: 10_000 })
  })

  it('refuses what compaction-basic would refuse when it first uses the model', () => {
    expect(compactionPlan({ ...defaults, contextWindow: 60_000, reservedOutput: 0 })).toEqual({ ok: false, reason: 'no-room' })
    expect(compactionPlan({ ...defaults, contextWindow: 272_000, reservedOutput: 0, thresholdRatio: 0.1 })).toEqual({ ok: false, reason: 'ratio' })
    expect(compactionPlan({ ...defaults, contextWindow: 272_000, reservedOutput: 0, thresholdRatio: 1.2 })).toEqual({ ok: false, reason: 'ratio' })
    expect(compactionPlan({ ...defaults, contextWindow: 272_000, reservedOutput: 0, retain: { tokens: 250_000 } })).toEqual({ ok: false, reason: 'retain' })
  })
})
