/**
 * The reset dialog of a built-in pi-ai provider card: what going back to the
 * built-in model list changes, and a button that does it. What shows when is
 * decided by `describeReset`; this file lays it out.
 */

import { useEffect, useState, type ReactNode } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ModelsRemote, ResetPreview } from '../../shared/models.wire.ts'
import { settle } from '../kit/settle.ts'
import { Folded, Groups } from './Groups.tsx'
import { describeReset, resetEffect, resetFailureText, type Note } from './model.ts'
import css from './RefreshSection.module.css'

type Phase =
  | { phase: 'loading' }
  | { phase: 'failed'; text: string }
  | { phase: 'ready'; preview: ResetPreview }

interface Props {
  provider: string
  name: string
  remote: ModelsRemote
  t: TranslateNS<'better-providers-models'>
  /** Close the dialog, leaving a notice on the card. */
  onClose(notice?: string): void
}

export function ResetDialog({ provider, name, remote, t, onClose }: Props): ReactNode {
  const [state, setState] = useState<Phase>({ phase: 'loading' })
  const [note, setNote] = useState<Note>()
  const [busy, setBusy] = useState(false)
  const [round, setRound] = useState(0)

  useEffect(() => {
    let current = true
    setState({ phase: 'loading' })
    void settle(() => remote.previewReset(provider)).then((result) => {
      if (!current) return
      setState(result.ok ? { phase: 'ready', preview: result.value } : { phase: 'failed', text: resetFailureText(result, t) })
    })
    return () => { current = false }
  }, [provider, round]) // eslint-disable-line react-hooks/exhaustive-deps

  const shown = state.phase === 'ready' ? describeReset(state.preview, t) : undefined

  const apply = (): void => {
    if (state.phase !== 'ready') return
    setBusy(true)
    setNote(undefined)
    void settle(() => remote.applyReset(state.preview.id)).then((result) => {
      setBusy(false)
      if (!result.ok) {
        setNote({ tone: 'error', text: resetFailureText(result, t) })
        return
      }
      const effect = resetEffect(result.value, t)
      if (effect.kind === 'close') onClose(effect.notice)
      else if (effect.kind === 'preview-again') {
        setNote({ tone: 'hint', text: effect.notice })
        setRound(value => value + 1)
      } else {
        setNote({ tone: 'error', text: effect.text })
      }
    })
  }

  return (
    <Modal
      open
      className={css['modal']}
      title={t('resetDialogTitle', { provider: name })}
      closeLabel={t('cancel')}
      onClose={() => { onClose() }}
      footer={shown?.offersChange === false
        ? <Button variant="outline" onClick={() => { onClose() }}>{t('close')}</Button>
        : (
            <>
              <Button variant="outline" onClick={() => { onClose() }}>{t('cancel')}</Button>
              {state.phase === 'failed'
                ? <Button variant="primary" onClick={() => { setNote(undefined); setRound(value => value + 1) }}>{t('retry')}</Button>
                : <Button variant="primary" disabled={busy || shown?.canApply !== true} onClick={apply}>{t('resetApply')}</Button>}
            </>
          )}
    >
      <div className={css['dialog']}>
        {state.phase === 'loading' && <p className={css['hint']} role="status">{t('resetLoading')}</p>}
        {state.phase === 'failed' && <p className={css['error']} role="alert">{state.text}</p>}
        {note !== undefined && <p className={css[note.tone]} role={note.tone === 'error' ? 'alert' : 'status'}>{note.text}</p>}
        {shown !== undefined && (
          <>
            {shown.notes.map(line => <p key={line.text} className={css[line.tone]}>{line.text}</p>)}
            <Groups groups={shown.groups.filter(group => !group.folded)} />
            {shown.groups.some(group => group.folded) && (
              <Folded showLabel={t('showUnchanged')} hideLabel={t('hideUnchanged')}>
                <Groups groups={shown.groups.filter(group => group.folded)} />
              </Folded>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}
