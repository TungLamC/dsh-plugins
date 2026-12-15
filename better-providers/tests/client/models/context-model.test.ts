import { describe, expect, it } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ContextView, ModelContext } from '../../../src/shared/models.wire.ts'
import { canRaise, checkForm, contextEffect, contextNotes, initialForm, modelSummary, tokens } from '../../../src/client/models/context-model.ts'

const t = ((key: string, params?: Record<string, unknown>) => params === undefined ? key : `${key} ${JSON.stringify(params)}`) as unknown as TranslateNS<'better-providers-models'>

const astra: ModelContext = {
  id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', contextWindow: 272_000, reservedOutput: 0, windowSet: true,
  codex: { defaultWindow: 272_000, maxWindow: 872_000 },
}
const fixed: ModelContext = {
  id: 'gpt-5.5', name: 'GPT-5.5', contextWindow: 272_000, reservedOutput: 0, windowSet: false,
  codex: { defaultWindow: 272_000, maxWindow: 272_000 }, locked: 'fixed',
}

const view: ContextView = {
  provider: 'openai-codex',
  models: [astra, fixed],
  limits: { status: 'read', clientVersion: '0.177.4' },
  revision: 7,
  firstWrite: false,
}

describe('tokens', () => {
  it('reads as people count them', () => {
    expect([tokens(272_000), tokens(206_464), tokens(1_050_000), tokens(900)]).toEqual(['272k', '206.5k', '1.05M', '900'])
  })
})

describe('context notes and summaries', () => {
  it('says where the limits came from, or why they are missing', () => {
    expect(contextNotes(view, t)).toEqual([{ tone: 'hint', text: 'context.limitsRead {"version":"0.177.4"}' }])
    expect(contextNotes({ ...view, limits: { status: 'signed-out' } }, t)).toEqual([{ tone: 'warn', text: 'context.signedOut' }])
    expect(contextNotes({ ...view, limits: { status: 'failed', reason: 'auth-expired' }, blocked: 'overridden' }, t).map(note => note.text))
      .toEqual(['blocked.overridden', 'context.limitsFailed.auth-expired'])
  })

  it('shows what Codex allows and when dsh compacts', () => {
    expect(modelSummary(astra, t)).toEqual([
      'context.codexRange {"default":"272k","max":"872k"}',
      'context.compactsAt {"trigger":"206.5k","room":"65.5k"}',
    ])
    expect(modelSummary(fixed, t)[0]).toBe('context.codexFixed {"default":"272k"}')
  })

  it('lets a window be raised only when Codex lists a larger maximum', () => {
    expect(canRaise(view, astra)).toBe(true)
    expect(canRaise(view, fixed)).toBe(false)
    expect(canRaise({ ...view, limits: { status: 'signed-out' } }, astra)).toBe(false)
  })
})

describe('checkForm', () => {
  it('sends the new window with the revision, and says where dsh would compact', () => {
    expect(checkForm(view, astra, { ...initialForm(astra), window: '872000' }, t)).toEqual({
      ok: true,
      change: { model: 'gpt-6.3-astra', contextWindow: 872_000, revision: 7 },
      contextWindow: 872_000,
      trigger: 697_600,
      outputRoom: 174_400,
      longContext: true,
    })
    const untouched = checkForm(view, astra, initialForm(astra), t)
    expect(untouched).toMatchObject({ ok: true, longContext: false })
    expect(untouched.ok && untouched.change).toBeUndefined()
  })

  it('goes back to the default with the preset', () => {
    expect(checkForm(view, fixed, { ...initialForm(fixed), windowDefault: true }, t)).toMatchObject({ ok: true, change: { contextWindow: null } })
  })

  it('refuses what the Host would refuse', () => {
    const error = (model: ModelContext, window: string) => {
      const checked = checkForm(view, model, { ...initialForm(model), window }, t)
      return checked.ok ? undefined : checked.error
    }
    expect(error(astra, '900000')).toBe('context.error.tooLarge {"max":"872k"}')
    expect(error(astra, '60000')).toBe('context.error.tooSmall')
    expect(error(fixed, '300000')).toBe('context.error.locked')
    expect(error(astra, 'lots')).toBe('context.error.window')
  })
})

describe('contextEffect', () => {
  it('reads the models again after a write, and stays with what went wrong', () => {
    expect(contextEffect({ status: 'applied' }, t)).toEqual({ kind: 'reload', notice: 'context.outcome.applied', tone: 'hint' })
    expect(contextEffect({ status: 'stale' }, t)).toEqual({ kind: 'reload', notice: 'context.outcome.stale', tone: 'warn' })
    expect(contextEffect({ status: 'blocked', reason: 'expression' }, t)).toEqual({ kind: 'error', text: 'blocked.expression' })
    expect(contextEffect({ status: 'rejected', detail: 'no' }, t)).toEqual({ kind: 'error', text: 'outcome.rejected {"detail":"no"}' })
  })
})
