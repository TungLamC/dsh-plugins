import { describe, expect, it } from 'vitest'
import { compactionPoint } from '../../src/shared/compaction.ts'

describe('compaction point', () => {
  it('compacts where compaction-basic does with its defaults', () => {
    expect(compactionPoint(272_000, 0)).toEqual({ ok: true, trigger: 206_464, outputRoom: 65_536 })
    expect(compactionPoint(500_000, 0)).toEqual({ ok: true, trigger: 400_000, outputRoom: 100_000 })
    expect(compactionPoint(872_000, 0)).toEqual({ ok: true, trigger: 697_600, outputRoom: 174_400 })
  })

  it('takes an output cap the route configures off the window', () => {
    expect(compactionPoint(272_000, 128_000)).toMatchObject({ ok: true, trigger: 78_464 })
  })

  it('refuses a window compaction-basic would refuse when it first uses the model', () => {
    expect(compactionPoint(60_000, 0)).toEqual({ ok: false })
    expect(compactionPoint(78_000, 0)).toEqual({ ok: false })
    expect(compactionPoint(100_000, 0)).toMatchObject({ ok: true })
  })
})
