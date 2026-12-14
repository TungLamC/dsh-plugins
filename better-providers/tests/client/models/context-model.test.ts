import { describe, expect, it } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ContextView, ModelContext } from '../../../src/shared/models.wire.ts'
import {
  canRaise, changes, checkForm, contextEffect, contextNotes, initialForm, modelSummary, tokens,
} from '../../../src/client/models/context-model.ts'

const t = ((key: string, params?: Record<string, unknown>) => params === undefined ? key : `${key} ${JSON.stringify(params)}`) as unknown as TranslateNS<'better-providers-models'>

const astra: ModelContext = {
  id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', contextWindow: 272_000, reservedOutput: 0, windowSet: true,
  codex: { defaultWindow: 272_000, maxWindow: 872_000 }, compaction: {},
}
const fixed: ModelContext = {
  id: 'gpt-5.5', name: 'GPT-5.5', contextWindow: 272_000, reservedOutput: 0, windowSet: false,
  codex: { defaultWindow: 272_000, maxWindow: 272_000 }, locked: 'fixed', compaction: { headroomTokens: 32_768 },
}

const view: ContextView = {
  provider: 'openai-codex',
  models: [astra, fixed],
  limits: { status: 'read', clientVersion: '0.177.4' },
  revision: 7,
  firstWrite: false,
  compaction: { thresholdRatio: 0.8, headroomTokens: 65_536, retain: { ratio: 0.16 }, stamp: 's1' },
}

describe('tokens', () => {
  it('reads as people count them', () => {
    expect([tokens(272_000), tokens(206_464), tokens(1_050_000), tokens(900)]).toEqual(['272k', '206.5k', '1.05M', '900'])
  })
})

describe('context notes and summaries', () => {
  it('says where the limits came from, or why they are missing', () => {
    expect(contextNotes(view, t)).toEqual([{ tone: 'hint', text: 'context.limitsRead {"version":"0.177.4"}' }])
    expect(contextNotes({ ...view, limits: { status: 'signed-out' }, compaction: undefined }, t)).toEqual([
      { tone: 'warn', text: 'context.signedOut' },
      { tone: 'hint', text: 'context.noCompaction' },
    ])
    expect(contextNotes({ ...view, compaction: { ...view.compaction!, blocked: 'presets' } }, t).map(note => note.text)).toContain('context.compactionPresets')
    expect(contextNotes({ ...view, limits: { status: 'failed', reason: 'auth-expired' }, blocked: 'overridden' }, t).map(note => note.text))
      .toEqual(['blocked.overridden', 'context.limitsFailed.auth-expired'])
  })

  it('shows what Codex allows and when dsh compacts', () => {
    expect(modelSummary(view, astra, t)).toEqual([
      'context.codexRange {"default":"272k","max":"872k"}',
      'context.compactsAt {"trigger":"206.5k","room":"65.5k"}',
    ])
    expect(modelSummary(view, fixed, t)).toEqual([
      'context.codexFixed {"default":"272k"}',
      'context.compactsAt {"trigger":"217.6k","room":"54.4k"}',
    ])
  })

  it('lets a window be raised only when Codex lists a larger maximum', () => {
    expect(canRaise(view, astra)).toBe(true)
    expect(canRaise(view, fixed)).toBe(false)
    expect(canRaise({ ...view, limits: { status: 'signed-out' } }, astra)).toBe(false)
  })
})

describe('checkForm', () => {
  it('sends only what changed, with the revision and the compaction stamp', () => {
    const form = { ...initialForm(astra), window: '872000', headroomTokens: '32768' }
    const checked = checkForm(view, astra, form, t)
    expect(checked).toMatchObject({
      ok: true,
      change: { model: 'gpt-6.3-astra', revision: 7, contextWindow: 872_000, headroomTokens: 32_768, stamp: 's1' },
      plan: { trigger: 697_600 },
      longContext: true,
    })
    const untouched = checkForm(view, astra, initialForm(astra), t)
    expect(untouched.ok && changes(untouched.change)).toBe(false)
  })

  it('goes back to the default with a preset, and to the global compaction setting with an empty field', () => {
    const back = checkForm(view, fixed, { ...initialForm(fixed), windowDefault: true, headroomTokens: '' }, t)
    expect(back).toMatchObject({ ok: true, change: { contextWindow: null, headroomTokens: null } })
  })

  it('refuses what the Host would refuse', () => {
    const error = (model: ModelContext, form: Partial<ReturnType<typeof initialForm>>) => {
      const checked = checkForm(view, model, { ...initialForm(model), ...form }, t)
      return checked.ok ? undefined : checked.error
    }
    expect(error(astra, { window: '900000' })).toBe('context.error.tooLarge {"max":"872k"}')
    expect(error(fixed, { window: '300000' })).toBe('context.error.locked')
    expect(error(astra, { window: 'lots' })).toBe('context.error.window')
    expect(error(astra, { thresholdRatio: '1.5' })).toBe('context.error.ratio')
    expect(error(astra, { thresholdRatio: '0.1' })).toBe('context.error.ratio')
    expect(error(astra, { headroomTokens: '300000' })).toBe('context.error.no-room')
    expect(error(astra, { headroomTokens: '-1' })).toBe('context.error.headroom')
    const perPreset = { ...view, compaction: { ...view.compaction!, blocked: 'presets' as const } }
    const blocked = checkForm(perPreset, astra, { ...initialForm(astra), headroomTokens: '32768' }, t)
    expect(blocked.ok ? undefined : blocked.error).toBe('context.compactionPresets')
    expect(checkForm(perPreset, astra, { ...initialForm(astra), window: '872000' }, t).ok).toBe(true)
  })
})

describe('contextEffect', () => {
  it('reads the models again after a write, and stays with what went wrong', () => {
    expect(contextEffect({ status: 'applied' }, t)).toEqual({ kind: 'reload', notice: 'context.outcome.applied', tone: 'hint' })
    expect(contextEffect({ status: 'stale' }, t)).toEqual({ kind: 'reload', notice: 'context.outcome.stale', tone: 'warn' })
    expect(contextEffect({ status: 'partial', detail: 'x' }, t)).toEqual({ kind: 'reload', notice: 'context.outcome.partial {"detail":"x"}', tone: 'warn' })
    expect(contextEffect({ status: 'blocked', reason: 'compaction-expression' }, t)).toEqual({ kind: 'error', text: 'context.compactionExpression' })
    expect(contextEffect({ status: 'blocked', reason: 'compaction-presets' }, t)).toEqual({ kind: 'error', text: 'context.compactionPresets' })
    expect(contextEffect({ status: 'rejected', detail: 'no' }, t)).toEqual({ kind: 'error', text: 'outcome.rejected {"detail":"no"}' })
  })
})
