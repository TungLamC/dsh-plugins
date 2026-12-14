/**
 * The context row on the card of a route whose service says how large its
 * windows may be (Codex): a button that opens a dialog listing each model's
 * window beside what Codex allows and when dsh compacts on it, where one model at
 * a time is edited. What shows and what is sent is decided by context-model.ts;
 * this file lays it out.
 */

import { useEffect, useState, type ReactNode } from 'react'
import { Button, Input, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { hasContextLimits, type ContextView, type ModelContext, type ModelsRemote } from '../../shared/models.wire.ts'
import { settle } from '../kit/settle.ts'
import {
  canRaise, changes, checkForm, contextEffect, contextNotes, initialForm, modelSummary, tokens, type ContextForm,
} from './context-model.ts'
import { failureText, type Note } from './model.ts'
import own from './ContextSection.module.css'
import css from './RefreshSection.module.css'

export interface Injected {
  remote: ModelsRemote
}

type Props = PropsRuntime<'better-providers.provider-card'> & InjectFace<Injected> & PropsLocale<'better-providers-models'>
type T = TranslateNS<'better-providers-models'>

export function ContextSection(props: Props): ReactNode {
  const { provider, configured } = props
  if (provider.declared === true || !configured || !hasContextLimits(provider.provider)) return null
  return <Row key={provider.provider} {...props} />
}

function Row({ provider, remote, t }: Props): ReactNode {
  const [open, setOpen] = useState(false)
  return (
    <section className={css['panel']} aria-label={t('context.title')}>
      <div className={css['header']}>
        <span className={own['summary']}>{t('context.summary')}</span>
        <span className={css['actions']}>
          <Button variant="outline" size="sm" onClick={() => { setOpen(true) }}>{t('context.open')}</Button>
        </span>
      </div>
      {open && <ContextDialog provider={provider.provider} name={provider.displayName} remote={remote} t={t} onClose={() => { setOpen(false) }} />}
    </section>
  )
}

type Phase =
  | { phase: 'loading' }
  | { phase: 'failed'; text: string }
  | { phase: 'ready'; view: ContextView }

interface DialogProps {
  provider: string
  name: string
  remote: ModelsRemote
  t: T
  onClose(): void
}

function ContextDialog({ provider, name, remote, t, onClose }: DialogProps): ReactNode {
  const [state, setState] = useState<Phase>({ phase: 'loading' })
  const [round, setRound] = useState(0)
  const [editing, setEditing] = useState<{ model: string; form: ContextForm }>()
  const [note, setNote] = useState<Note>()
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    void settle(() => remote.context(provider, controller.signal)).then((result) => {
      if (controller.signal.aborted) return
      setState(result.ok ? { phase: 'ready', view: result.value } : { phase: 'failed', text: failureText(result, t) })
    })
    return () => { controller.abort() }
  }, [provider, round]) // eslint-disable-line react-hooks/exhaustive-deps

  const view = state.phase === 'ready' ? state.view : undefined

  const save = (model: ModelContext, form: ContextForm): void => {
    if (view === undefined) return
    const checked = checkForm(view, model, form, t)
    if (!checked.ok || !changes(checked.change)) return
    setBusy(true)
    setNote(undefined)
    void settle(() => remote.setContext(provider, checked.change)).then((result) => {
      setBusy(false)
      if (!result.ok) {
        setNote({ tone: 'error', text: failureText(result, t) })
        return
      }
      const effect = contextEffect(result.value, t)
      if (effect.kind === 'error') {
        setNote({ tone: 'error', text: effect.text })
        return
      }
      setNote({ tone: effect.tone, text: effect.notice })
      setEditing(undefined)
      setRound(value => value + 1)
    })
  }

  return (
    <Modal
      open
      className={css['modal']}
      title={t('context.dialogTitle', { provider: name })}
      closeLabel={t('cancel')}
      onClose={onClose}
      footer={state.phase === 'failed'
        ? (
            <>
              <Button variant="outline" onClick={onClose}>{t('close')}</Button>
              <Button variant="primary" onClick={() => { setState({ phase: 'loading' }); setRound(value => value + 1) }}>{t('retry')}</Button>
            </>
          )
        : <Button variant="outline" onClick={onClose}>{t('close')}</Button>}
    >
      <div className={css['dialog']}>
        {state.phase === 'loading' && <p className={css['hint']} role="status">{t('context.loading')}</p>}
        {state.phase === 'failed' && <p className={css['error']} role="alert">{state.text}</p>}
        {note !== undefined && <p className={css[note.tone]} role={note.tone === 'error' ? 'alert' : 'status'}>{note.text}</p>}
        {view !== undefined && (
          <>
            {contextNotes(view, t).map(line => <p key={line.text} className={css[line.tone]}>{line.text}</p>)}
            <div className={css['groups']}>
              <ul className={css['items']}>
                {view.models.map(model => (
                  <li key={model.id} className={css['item']}>
                    <div className={css['itemLine']}>
                      <span className={css['itemName']}>{model.name}</span>
                      {model.name !== model.id && <span className={css['itemId']}>{model.id}</span>}
                      <span className={own['window']}>{tokens(model.contextWindow)}</span>
                      {model.codex !== undefined && model.contextWindow !== model.codex.defaultWindow && <Tag>{t('context.windowSet')}</Tag>}
                      {editing?.model !== model.id && (
                        <span className={own['edit']}>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busy || view.blocked !== undefined}
                            onClick={() => { setNote(undefined); setEditing({ model: model.id, form: initialForm(model) }) }}
                          >
                            {t('context.edit')}
                          </Button>
                        </span>
                      )}
                    </div>
                    {modelSummary(view, model, t).map(line => <p key={line} className={css['description']}>{line}</p>)}
                    {editing?.model === model.id && (
                      <EditForm
                        view={view}
                        model={model}
                        form={editing.form}
                        busy={busy}
                        t={t}
                        onChange={(form) => { setEditing({ model: model.id, form }) }}
                        onCancel={() => { setEditing(undefined) }}
                        onSave={() => { save(model, editing.form) }}
                      />
                    )}
                  </li>
                ))}
              </ul>
            </div>
          </>
        )}
      </div>
    </Modal>
  )
}

interface EditProps {
  view: ContextView
  model: ModelContext
  form: ContextForm
  busy: boolean
  t: T
  onChange(form: ContextForm): void
  onCancel(): void
  onSave(): void
}

function EditForm({ view, model, form, busy, t, onChange, onCancel, onSave }: EditProps): ReactNode {
  const raise = canRaise(view, model)
  const checked = checkForm(view, model, form, t)
  const max = model.codex?.maxWindow
  const fallback = model.codex?.defaultWindow
  return (
    <div className={own['form']}>
      <div className={own['field']}>
        <span className={own['fieldLabel']}>{t('context.window')}</span>
        <div className={own['presets']}>
          <Button
            variant={form.windowDefault ? 'primary' : 'outline'}
            size="sm"
            disabled={busy || (fallback === undefined && !model.windowSet)}
            onClick={() => { onChange({ ...form, windowDefault: true, window: String(fallback ?? model.contextWindow) }) }}
          >
            {t('context.presetDefault', { value: fallback === undefined ? '' : tokens(fallback) })}
          </Button>
          {raise && max !== undefined && (
            <Button
              variant={!form.windowDefault && form.window === String(max) ? 'primary' : 'outline'}
              size="sm"
              disabled={busy}
              onClick={() => { onChange({ ...form, windowDefault: false, window: String(max) }) }}
            >
              {t('context.presetMax', { value: tokens(max) })}
            </Button>
          )}
          <Input
            className={own['input']}
            inputMode="numeric"
            aria-label={t('context.custom')}
            value={form.window}
            disabled={busy || !raise}
            onChange={(event) => { onChange({ ...form, windowDefault: false, window: event.currentTarget.value }) }}
          />
        </div>
      </div>
      {view.compaction !== undefined && view.compaction.blocked === undefined && (
        <>
          <label className={own['field']}>
            <span className={own['fieldLabel']}>{t('context.thresholdRatio')}</span>
            <Input
              className={own['input']}
              inputMode="decimal"
              placeholder={String(view.compaction.thresholdRatio)}
              value={form.thresholdRatio}
              disabled={busy}
              onChange={(event) => { onChange({ ...form, thresholdRatio: event.currentTarget.value }) }}
            />
            <span className={css['description']}>{t('context.thresholdRatioHint', { value: view.compaction.thresholdRatio })}</span>
          </label>
          <label className={own['field']}>
            <span className={own['fieldLabel']}>{t('context.headroomTokens')}</span>
            <Input
              className={own['input']}
              inputMode="numeric"
              placeholder={String(view.compaction.headroomTokens)}
              value={form.headroomTokens}
              disabled={busy}
              onChange={(event) => { onChange({ ...form, headroomTokens: event.currentTarget.value }) }}
            />
            <span className={css['description']}>{t('context.headroomTokensHint', { value: view.compaction.headroomTokens })}</span>
          </label>
        </>
      )}
      {checked.ok
        ? (
            <>
              {checked.plan !== undefined && (
                <p className={css['hint']} role="status">
                  {t('context.plan', {
                    trigger: tokens(checked.plan.trigger),
                    percent: Math.round(checked.plan.trigger / checked.contextWindow * 100),
                    room: tokens(checked.plan.outputRoom),
                  })}
                </p>
              )}
              {checked.longContext && <p className={css['warn']}>{t('context.longContext')}</p>}
            </>
          )
        : <p className={css['error']} role="alert">{checked.error}</p>}
      <div className={own['buttons']}>
        <Button variant="outline" size="sm" disabled={busy} onClick={onCancel}>{t('cancel')}</Button>
        <Button variant="primary" size="sm" disabled={busy || !checked.ok || !changes(checked.change)} onClick={onSave}>{t('context.save')}</Button>
      </div>
    </div>
  )
}
