/**
 * What the context dialog shows and sends, as plain data: each model's window
 * beside what Codex allows, when dsh compacts on it, and one model's edit turned
 * into a change the Host checks again. The components only lay it out.
 */

import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { compactionPlan, type CompactionPlan } from '../../shared/compaction.ts'
import type { ContextChange, ContextOutcome, ContextView, ModelContext } from '../../shared/models.wire.ts'
import type { Note } from './model.ts'

type T = TranslateNS<'better-providers-models'>

/** Above this many input tokens a Codex request is billed at the long-context price. */
export const LONG_CONTEXT = 272_000

/** A token count as people read it: 272k, 1.05M. */
export function tokens(value: number): string {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(2))}M`
  if (value >= 1_000) return `${Number((value / 1_000).toFixed(1))}k`
  return String(value)
}

/** What the dialog says above the models. */
export function contextNotes(view: ContextView, t: T): Note[] {
  const notes: Note[] = []
  if (view.blocked !== undefined) notes.push({ tone: 'error', text: t(`blocked.${view.blocked}`) })
  else if (view.firstWrite) notes.push({ tone: 'warn', text: t('firstWrite') })
  switch (view.limits.status) {
    case 'read':
      notes.push({ tone: 'hint', text: t('context.limitsRead', { version: view.limits.clientVersion }) })
      break
    case 'signed-out':
      notes.push({ tone: 'warn', text: t('context.signedOut') })
      break
    case 'failed':
      notes.push({ tone: 'warn', text: t(`context.limitsFailed.${view.limits.reason}`) })
  }
  if (view.compaction === undefined) notes.push({ tone: 'hint', text: t('context.noCompaction') })
  else if (view.compaction.blocked === 'presets') notes.push({ tone: 'hint', text: t('context.compactionPresets') })
  else if (view.compaction.blocked !== undefined) notes.push({ tone: 'warn', text: t('context.compactionExpression') })
  return notes
}

/** Whether the model's window can be raised: Codex lists it with a maximum above its default. */
export function canRaise(view: ContextView, model: ModelContext): boolean {
  return view.limits.status === 'read' && model.codex !== undefined && model.locked === undefined
}

/** When dsh compacts on the model with these settings; undefined when the profile runs no compaction-basic. */
export function planOf(view: ContextView, model: ModelContext, settings: { contextWindow: number; thresholdRatio?: number; headroomTokens?: number }): CompactionPlan | undefined {
  if (view.compaction === undefined) return undefined
  return compactionPlan({
    contextWindow: settings.contextWindow,
    reservedOutput: model.reservedOutput,
    thresholdRatio: settings.thresholdRatio ?? view.compaction.thresholdRatio,
    headroomTokens: settings.headroomTokens ?? view.compaction.headroomTokens,
    retain: view.compaction.retain,
  })
}

/** One model's line: its window, what Codex allows, and when dsh compacts. */
export function modelSummary(view: ContextView, model: ModelContext, t: T): string[] {
  const lines: string[] = []
  if (model.codex !== undefined) {
    lines.push(model.codex.maxWindow !== undefined && model.codex.maxWindow > model.codex.defaultWindow
      ? t('context.codexRange', { default: tokens(model.codex.defaultWindow), max: tokens(model.codex.maxWindow) })
      : t('context.codexFixed', { default: tokens(model.codex.defaultWindow) }))
  } else if (model.locked === 'not-listed') {
    lines.push(t('context.notListed'))
  }
  const plan = planOf(view, model, { contextWindow: model.contextWindow, ...model.compaction })
  if (plan?.ok === true) lines.push(t('context.compactsAt', { trigger: tokens(plan.trigger), room: tokens(plan.outputRoom) }))
  return lines
}

/** One model's edit as typed: empty compaction fields follow the global settings. */
export interface ContextForm {
  /** The window typed, or chosen with a preset. */
  window: string
  /** The default preset was chosen: go back to Codex's default. */
  windowDefault: boolean
  thresholdRatio: string
  headroomTokens: string
}

export function initialForm(model: ModelContext): ContextForm {
  return {
    window: String(model.contextWindow),
    windowDefault: false,
    thresholdRatio: model.compaction.thresholdRatio === undefined ? '' : String(model.compaction.thresholdRatio),
    headroomTokens: model.compaction.headroomTokens === undefined ? '' : String(model.compaction.headroomTokens),
  }
}

export type FormCheck =
  | { ok: true; change: ContextChange; plan?: Extract<CompactionPlan, { ok: true }>; contextWindow: number; longContext: boolean }
  | { ok: false; error: string }

function integer(text: string): number | undefined {
  const value = Number(text.trim().replaceAll(',', '').replaceAll('_', ''))
  return text.trim() !== '' && Number.isInteger(value) && value > 0 ? value : undefined
}

/** The change an edit makes, checked as the Host checks it; fields left as they were are not sent. */
export function checkForm(view: ContextView, model: ModelContext, form: ContextForm, t: T): FormCheck {
  let contextWindow = model.contextWindow
  let windowChange: number | null | undefined
  if (form.windowDefault) {
    if (model.codex === undefined && !model.windowSet) windowChange = undefined
    else {
      windowChange = null
      contextWindow = model.codex?.defaultWindow ?? model.contextWindow
    }
  } else {
    const typed = integer(form.window)
    if (typed === undefined) return { ok: false, error: t('context.error.window') }
    if (typed !== model.contextWindow) {
      if (!canRaise(view, model)) return { ok: false, error: t('context.error.locked') }
      const max = model.codex!.maxWindow ?? model.codex!.defaultWindow
      if (typed > max) return { ok: false, error: t('context.error.tooLarge', { max: tokens(max) }) }
      windowChange = typed
      contextWindow = typed
    }
  }

  const ratioText = form.thresholdRatio.trim()
  const ratio = ratioText === '' ? undefined : Number(ratioText)
  if (ratio !== undefined && !(ratio > 0 && ratio <= 1)) return { ok: false, error: t('context.error.ratio') }
  const headroomText = form.headroomTokens.trim()
  const headroom = headroomText === '' ? undefined : integer(headroomText)
  if (headroomText !== '' && headroom === undefined) return { ok: false, error: t('context.error.headroom') }
  const same = <V>(next: V | undefined, before: V | undefined): V | null | undefined => next === before ? undefined : next ?? null

  const change: ContextChange = {
    model: model.id,
    revision: view.revision,
    ...windowChange === undefined ? {} : { contextWindow: windowChange },
  }
  if (view.compaction !== undefined) {
    const ratioChange = same(ratio, model.compaction.thresholdRatio)
    const headroomChange = same(headroom, model.compaction.headroomTokens)
    if (ratioChange !== undefined) change.thresholdRatio = ratioChange
    if (headroomChange !== undefined) change.headroomTokens = headroomChange
    if (ratioChange !== undefined || headroomChange !== undefined) change.stamp = view.compaction.stamp
  } else if (ratio !== undefined || headroom !== undefined) {
    return { ok: false, error: t('context.noCompaction') }
  }
  if (view.compaction?.blocked !== undefined && (change.thresholdRatio !== undefined || change.headroomTokens !== undefined)) {
    return { ok: false, error: t(view.compaction.blocked === 'presets' ? 'context.compactionPresets' : 'context.compactionExpression') }
  }

  const plan = planOf(view, model, {
    contextWindow,
    ...ratio === undefined ? {} : { thresholdRatio: ratio },
    ...headroom === undefined ? {} : { headroomTokens: headroom },
  })
  if (plan !== undefined && !plan.ok) return { ok: false, error: t(`context.error.${plan.reason}`) }
  return { ok: true, change, ...plan === undefined ? {} : { plan }, contextWindow, longContext: contextWindow > LONG_CONTEXT }
}

/** Whether the change changes anything. */
export function changes(change: ContextChange): boolean {
  return change.contextWindow !== undefined || change.thresholdRatio !== undefined || change.headroomTokens !== undefined
}

/** What a change's outcome does to the dialog: read the models again with a notice, or stay with an error. */
export function contextEffect(outcome: ContextOutcome, t: T): { kind: 'reload'; notice: string; tone: Note['tone'] } | { kind: 'error'; text: string } {
  switch (outcome.status) {
    case 'applied':
    case 'unchanged':
      return { kind: 'reload', notice: t(`context.outcome.${outcome.status}`), tone: 'hint' }
    case 'stale':
      return { kind: 'reload', notice: t('context.outcome.stale'), tone: 'warn' }
    case 'partial':
      return { kind: 'reload', notice: t('context.outcome.partial', { detail: outcome.detail }), tone: 'warn' }
    case 'blocked':
      if (outcome.reason === 'compaction-expression') return { kind: 'error', text: t('context.compactionExpression') }
      if (outcome.reason === 'compaction-presets') return { kind: 'error', text: t('context.compactionPresets') }
      return { kind: 'error', text: t(`blocked.${outcome.reason}`) }
    case 'rejected':
      return { kind: 'error', text: t('outcome.rejected', { detail: outcome.detail }) }
  }
}
