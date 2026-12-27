import { describe, expect, it } from 'vitest'
import { compactionPoint } from '../../src/shared/compaction.ts'

describe('compaction point', () => {
  it('compacts where compaction-basic does with its defaults', () => {
    expect(compactionPoint(272_000)).toEqual({ ok: true, trigger: 239_232, outputRoom: 32_768 })
    expect(compactionPoint(500_000)).toEqual({ ok: true, trigger: 450_000, outputRoom: 50_000 })
    expect(compactionPoint(872_000)).toEqual({ ok: true, trigger: 784_800, outputRoom: 87_200 })
  })

  it('refuses a window compaction-basic cannot compact on', () => {
    expect(compactionPoint(32_768)).toEqual({ ok: false })
    expect(compactionPoint(32_769)).toMatchObject({ ok: true })
  })
})
