/**
 * The models row on a built-in pi-ai provider card: where the models are read
 * from, a button that opens a dialog comparing the route with pi-ai's newest
 * catalog of those sources, and one that opens the dialog resetting the route to the built-in
 * list (ResetDialog.tsx). In the refresh dialog the new models are checked to add
 * and the withdrawn ones to keep; writing applies the choice. What shows when is
 * decided by `describePreview`; this file lays it out.
 */

import { Fragment, useEffect, useState, type ReactNode } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { CATALOG_SOURCES, type CatalogChoice, type CatalogPreview, type CatalogSource, type ModelsRemote } from '../../shared/models.wire.ts'
import { settle } from '../kit/settle.ts'
import { Folded, Groups } from './Groups.tsx'
import { defaultChoice, describePreview, failureText, outcomeEffect, toggle, type Note } from './model.ts'
import css from './RefreshSection.module.css'
import { ResetDialog } from './ResetDialog.tsx'

export interface Injected {
  remote: ModelsRemote
}

type Props = PropsRuntime<'better-providers.provider-card'> & InjectFace<Injected> & PropsLocale<'better-providers-models'>
type T = TranslateNS<'better-providers-models'>

export function RefreshSection(props: Props): ReactNode {
  const { provider, configured } = props
  // Only a route pi-ai ships has a catalog to refresh from and a built-in list to go back to.
  if (provider.declared === true || !configured) return null
  return <Section key={provider.provider} {...props} />
}

function Section({ provider, remote, t }: Props): ReactNode {
  const [open, setOpen] = useState<'refresh' | 'reset'>()
  const [notice, setNotice] = useState<string>()
  const close = (next?: string): void => { setOpen(undefined); setNotice(next) }
  const sources = Object.keys(CATALOG_SOURCES) as CatalogSource[]
  return (
    <section className={css['panel']} aria-label={t('title')}>
      <div className={css['header']}>
        <span className={css['source']}>
          {t('source')}
          {sources.map((source, index) => (
            <Fragment key={source}>
              {index > 0 && t('sourceSeparator')}
              <code className={css['url']} title={CATALOG_SOURCES[source].url(provider.provider)}>{CATALOG_SOURCES[source].label}</code>
            </Fragment>
          ))}
        </span>
        <span className={css['actions']}>
          <Button variant="outline" size="sm" onClick={() => { setNotice(undefined); setOpen('refresh') }}>{t('refresh')}</Button>
          <Button variant="outline" size="sm" onClick={() => { setNotice(undefined); setOpen('reset') }}>{t('reset')}</Button>
        </span>
      </div>
      {notice !== undefined && <p className={css['hint']} role="status">{notice}</p>}
      {open === 'refresh' && <RefreshDialog provider={provider.provider} name={provider.displayName} remote={remote} t={t} onClose={close} />}
      {open === 'reset' && <ResetDialog provider={provider.provider} name={provider.displayName} remote={remote} t={t} onClose={close} />}
    </section>
  )
}

type Phase =
  | { phase: 'loading' }
  | { phase: 'failed'; text: string }
  | { phase: 'ready'; preview: CatalogPreview; choice: CatalogChoice }

interface DialogProps {
  provider: string
  name: string
  remote: ModelsRemote
  t: T
  /** Close the dialog, leaving a notice on the card. */
  onClose(notice?: string): void
}

function RefreshDialog({ provider, name, remote, t, onClose }: DialogProps): ReactNode {
  const [state, setState] = useState<Phase>({ phase: 'loading' })
  const [note, setNote] = useState<Note>()
  const [busy, setBusy] = useState(false)
  const [round, setRound] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    setState({ phase: 'loading' })
    void settle(() => remote.preview(provider, controller.signal)).then((result) => {
      if (controller.signal.aborted) return
      setState(result.ok
        ? { phase: 'ready', preview: result.value, choice: defaultChoice(result.value) }
        : { phase: 'failed', text: failureText(result, t) })
    })
    return () => { controller.abort() }
  }, [provider, round]) // eslint-disable-line react-hooks/exhaustive-deps

  const shown = state.phase === 'ready' ? describePreview(state.preview, state.choice, t) : undefined

  const apply = (): void => {
    if (state.phase !== 'ready') return
    setBusy(true)
    setNote(undefined)
    void settle(() => remote.apply(state.preview.id, state.choice)).then((result) => {
      setBusy(false)
      if (!result.ok) {
        setNote({ tone: 'error', text: failureText(result, t) })
        return
      }
      const effect = outcomeEffect(result.value, t)
      if (effect.kind === 'close') onClose(effect.notice)
      else if (effect.kind === 'preview-again') {
        setNote({ tone: 'hint', text: effect.notice })
        setRound(value => value + 1)
      } else {
        setNote({ tone: 'error', text: effect.text })
      }
    })
  }

  const check = (group: 'added' | 'removed', id: string, on: boolean): void => {
    setState(current => current.phase === 'ready' ? { ...current, choice: toggle(current.preview, current.choice, group, id, on) } : current)
  }

  return (
    <Modal
      open
      className={css['modal']}
      title={t('dialogTitle', { provider: name })}
      closeLabel={t('cancel')}
      onClose={() => { onClose() }}
      footer={shown?.offersChange === false
        ? <Button variant="outline" onClick={() => { onClose() }}>{t('close')}</Button>
        : (
            <>
              <Button variant="outline" onClick={() => { onClose() }}>{t('cancel')}</Button>
              {state.phase === 'failed'
                ? <Button variant="primary" onClick={() => { setNote(undefined); setRound(value => value + 1) }}>{t('retry')}</Button>
                : <Button variant="primary" disabled={busy || shown?.canApply !== true} onClick={apply}>{t('apply')}</Button>}
            </>
          )}
    >
      <div className={css['dialog']}>
        {state.phase === 'loading' && <p className={css['hint']} role="status">{t('loading')}</p>}
        {state.phase === 'failed' && <p className={css['error']} role="alert">{state.text}</p>}
        {note !== undefined && <p className={css[note.tone]} role={note.tone === 'error' ? 'alert' : 'status'}>{note.text}</p>}
        {shown !== undefined && (
          <>
            {shown.notes.map(line => <p key={line.text} className={css[line.tone]}>{line.text}</p>)}
            <Groups groups={shown.groups.filter(group => !group.folded)} disabled={busy || !shown.canWrite} onCheck={check} />
            {shown.groups.some(group => group.folded) && (
              <Folded showLabel={t('showUnchanged')} hideLabel={t('hideUnchanged')}>
                <Groups groups={shown.groups.filter(group => group.folded)} disabled={busy || !shown.canWrite} onCheck={check} />
              </Folded>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}
