/**
 * What the context dialog shows and sends, as plain data: each model's window
 * beside what Codex allows and when dsh compacts on it, and one model's edit
 * turned into a change the Host checks again. The components only lay it out.
 */

import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { compactionPoint } from '../../shared/compaction.ts'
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
  return notes
}

/** Whether the model's window can be raised: Codex lists it with a maximum above its default. */
export function canRaise(view: ContextView, model: ModelContext): boolean {
  return view.limits.status === 'read' && model.codex !== undefined && model.locked === undefined
}

/** One model's line: what Codex allows, and when dsh compacts. */
export function modelSummary(model: ModelContext, t: T): string[] {
  const lines: string[] = []
  if (model.codex !== undefined) {
    lines.push(model.codex.maxWindow !== undefined && model.codex.maxWindow > model.codex.defaultWindow
      ? t('context.codexRange', { default: tokens(model.codex.defaultWindow), max: tokens(model.codex.maxWindow) })
      : t('context.codexFixed', { default: tokens(model.codex.defaultWindow) }))
  } else if (model.locked === 'not-listed') {
    lines.push(t('context.notListed'))
  }
  const point = compactionPoint(model.contextWindow, model.reservedOutput)
  if (point.ok) lines.push(t('context.compactsAt', { trigger: tokens(point.trigger), room: tokens(point.outputRoom) }))
  return lines
}

/** One model's edit as typed. */
export interface ContextForm {
  /** The window typed, or chosen with a preset. */
  window: string
  /** The default preset was chosen: go back to Codex's default. */
  windowDefault: boolean
}

export function initialForm(model: ModelContext): ContextForm {
  return { window: String(model.contextWindow), windowDefault: false }
}

export type FormCheck =
  /** `change` is undefined when the edit leaves the window as it is. */
  | { ok: true; change?: ContextChange; contextWindow: number; trigger: number; outputRoom: number; longContext: boolean }
  | { ok: false; error: string }

function integer(text: string): number | undefined {
  const value = Number(text.trim().replaceAll(',', '').replaceAll('_', ''))
  return text.trim() !== '' && Number.isInteger(value) && value > 0 ? value : undefined
}

/** The change an edit makes, checked as the Host checks it. */
export function checkForm(view: ContextView, model: ModelContext, form: ContextForm, t: T): FormCheck {
  let contextWindow = model.contextWindow
  let change: ContextChange | undefined
  if (form.windowDefault) {
    if (model.codex !== undefined || model.windowSet) {
      change = { model: model.id, contextWindow: null, revision: view.revision }
      contextWindow = model.codex?.defaultWindow ?? model.contextWindow
    }
  } else {
    const typed = integer(form.window)
    if (typed === undefined) return { ok: false, error: t('context.error.window') }
    if (typed !== model.contextWindow) {
      if (!canRaise(view, model)) return { ok: false, error: t('context.error.locked') }
      const max = model.codex!.maxWindow ?? model.codex!.defaultWindow
      if (typed > max) return { ok: false, error: t('context.error.tooLarge', { max: tokens(max) }) }
      change = { model: model.id, contextWindow: typed, revision: view.revision }
      contextWindow = typed
    }
  }
  const point = compactionPoint(contextWindow, model.reservedOutput)
  if (!point.ok) return { ok: false, error: t('context.error.tooSmall') }
  return { ok: true, ...change === undefined ? {} : { change }, contextWindow, trigger: point.trigger, outputRoom: point.outputRoom, longContext: contextWindow > LONG_CONTEXT }
}

/** What a change's outcome does to the dialog: read the models again with a notice, or stay with an error. */
export function contextEffect(outcome: ContextOutcome, t: T): { kind: 'reload'; notice: string; tone: Note['tone'] } | { kind: 'error'; text: string } {
  switch (outcome.status) {
    case 'applied':
    case 'unchanged':
      return { kind: 'reload', notice: t(`context.outcome.${outcome.status}`), tone: 'hint' }
    case 'stale':
      return { kind: 'reload', notice: t('context.outcome.stale'), tone: 'warn' }
    case 'blocked':
      return { kind: 'error', text: t(`blocked.${outcome.reason}`) }
    case 'rejected':
      return { kind: 'error', text: t('outcome.rejected', { detail: outcome.detail }) }
  }
}
