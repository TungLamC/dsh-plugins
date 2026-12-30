/**
 * The agent-mode chip on the new-session screen, in place of dsh's preset chip
 * (`conversation.hero.agentPreset`).
 *
 * The chip shows the engine that will run the task: dsh's own mark for its
 * modes, the harness brand for Claude Code, Codex and Antigravity. The menu
 * groups the modes by engine. dsh's modes carry dsh's own descriptions; the
 * harnesses carry this plugin's short ones. On a blank session, picking a mode
 * of the other engine opens a session created with that mode rather than
 * switching this one (see `modes.ts`); only the row's tooltip says so.
 *
 * ↑/↓ move, Enter picks, Escape closes; a click outside closes.
 *
 * Opening a workspace names no mode, and dsh would switch a blank session it
 * reuses there to the default one; `keep-mode.ts` has the page ask for the
 * blank's own mode instead. Should a blank all the same be switched to the
 * other engine in place (another plugin's `agentPresets.select`), dsh rebuilds
 * that session and the page keeps it flagged as removed. Under the chip a note
 * then says to reload, the only way back to a working composer.
 */
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import {
  FishLogo,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  MenuGroup,
  MenuSurface,
  observeStickyMenuGroups,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { UseSessionRetainInfo, UseSessions } from '@deepseek-ai/dsh-client-ui-session/client'
/** dsh's session-optional selector hook: undefined while no session is current. */
type MaybeSelector = <S>(select: (snapshot: unknown) => S) => S | undefined
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { HarnessId } from '../shared/types.ts'
import { BrandIcon } from './BrandIcon.tsx'
import type { LocaleKey, Translate } from './locales.ts'
import { sameKind, type ModeOption, type Modes } from './modes.ts'
import './mode.css'

interface ModeSeatProps {
  sessionId: string | undefined
  useSession: MaybeSelector
  useSessions: UseSessions
  useSessionRetainInfo: UseSessionRetainInfo
  modes: Modes
  t: Translate
}

/** A harness's row says in one line what it runs on; the preset's own description is long and English only. */
const HARNESS_DESCRIPTION: Record<HarnessId, LocaleKey> = {
  'claude-code': 'modeDescriptionClaude',
  codex: 'modeDescriptionCodex',
  antigravity: 'modeDescriptionAntigravity',
}

function ModeIcon({ option, size = 16 }: { option: ModeOption | undefined; size?: number }) {
  return option?.harness ? <BrandIcon harness={option.harness} size={size} /> : <FishLogo size={size} />
}

export function ModeSeat({ sessionId, useSession, useSessions, useSessionRetainInfo, modes, t }: ModeSeatProps) {
  const state = useSyncExternalStore(modes.subscribe, modes.getSnapshot)
  const main = useSessionRetainInfo((info) => sessionId === undefined || (info?.retainedBy.mainView ?? 0) > 0)
  const listed = useSessions((list) => {
    const value = sessionId === undefined ? undefined : list.byId[sessionId as SessionId]?.projectionValues?.agentPreset
    return typeof value === 'string' ? value : undefined
  })
  const blank = useSessions((list) => sessionId !== undefined && list.byId[sessionId as SessionId]?.blank === true)
  // Flagged removed by the page but back in the list: rebuilt on another engine, not deleted.
  const removed = useSession((snapshot) => (snapshot as { removed?: boolean }).removed === true) === true
  const listedAgain = useSessions((list) => sessionId !== undefined && list.byId[sessionId as SessionId] !== undefined)
  const replaced = removed && listedAgain
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [highlighted, setHighlighted] = useState(0)
  const root = useRef<HTMLDivElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const id = useId()
  const anchorName = `--nh-mode-${id.replaceAll(':', '')}`

  useEffect(() => modes.load(), [modes])
  // A pick staged before the session existed reaches it once it is current.
  useEffect(() => {
    if (sessionId !== undefined && blank) modes.settle(sessionId)
  }, [modes, sessionId, blank])

  const current = state.staged ?? listed ?? state.fallback
  // The session may run a mode the menu does not offer; with no session and no default there is none to name.
  const chosen = current === '' ? undefined : modes.display(current)
  // dsh's loop first, then the harnesses, each in roster order.
  const groups = useMemo(
    () =>
      [
        { key: 'dsh', label: t('modeGroupDsh'), options: state.options.filter((option) => !option.harness) },
        { key: 'native', label: t('modeGroupNative'), options: state.options.filter((option) => option.harness) },
      ].filter((group) => group.options.length > 0),
    [state.options, t],
  )
  const flat = useMemo(() => groups.flatMap((group) => group.options), [groups])

  useEffect(() => {
    if (!open) return
    setHighlighted(Math.max(0, flat.findIndex((option) => option.id === current)))
    const outside = (event: PointerEvent) => {
      const target = event.target
      if (target instanceof Node && (root.current?.contains(target) || menu.current?.contains(target))) return
      setOpen(false)
    }
    document.addEventListener('pointerdown', outside, true)
    return () => document.removeEventListener('pointerdown', outside, true)
  }, [open, flat, current])
  useEffect(() => {
    if (open) list.current?.querySelector<HTMLElement>('[data-highlighted]')?.scrollIntoView({ block: 'nearest' })
  }, [open, highlighted])
  // A group heading sticks to the top while its rows scroll under it; dsh paints it only once observed.
  useEffect(() => {
    if (open && list.current) return observeStickyMenuGroups(list.current)
  }, [open, groups])

  if (!main || state.options.length === 0) return null

  const pick = async (option: ModeOption) => {
    setOpen(false)
    trigger.current?.focus()
    setFailure('')
    setBusy(true)
    try {
      const refused = await modes.choose(sessionId, option.id)
      if (refused) setFailure(t('modeFailed', { name: option.name, reason: refused }))
    } catch (error) {
      setFailure(t('modeFailed', { name: option.name, reason: error instanceof Error ? error.message : String(error) }))
    } finally {
      setBusy(false)
    }
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (!open) return
    if (event.key === 'Escape') {
      event.preventDefault()
      setOpen(false)
      trigger.current?.focus()
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      setHighlighted((index) => (index + step + flat.length) % flat.length)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const option = flat[highlighted]
      if (option) void pick(option)
    } else if (event.key === 'Tab') setOpen(false)
  }
  const error = failure || state.error || ''

  return (
    <div ref={root} className="nh-mode" onKeyDown={onKeyDown}>
      <button
        ref={trigger}
        type="button"
        className="nh-mode-trigger"
        style={{ anchorName }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? `${id}-menu` : undefined}
        aria-busy={busy}
        title={error || t('modeHint')}
        disabled={busy}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="nh-brand nh-mode-trigger-icon">
          <ModeIcon option={chosen} />
        </span>
        <span className="nh-mode-trigger-label">{chosen?.name ?? t('modeChoose')}</span>
        {busy ? (
          <StateDot state="ongoing" />
        ) : (
          <IconChevronDownOutlineRegular size={12} className={`nh-picker-chevron${open ? ' is-open' : ''}`} />
        )}
      </button>
      {replaced && !open ? (
        <div className="nh-mode-note" role="status">
          <span>{t('engineReplaced')}</span>
          <button type="button" onClick={() => window.location.reload()}>
            {t('reload')}
          </button>
        </div>
      ) : (
        error &&
        !open && (
          <div className="nh-mode-error" role="alert">
            {error}
          </div>
        )
      )}
      {open &&
        createPortal(
          <MenuSurface ref={menu} className="nh-mode-menu" style={{ positionAnchor: anchorName }} onKeyDown={onKeyDown}>
            {/* The surface keeps its material still; only this list scrolls. */}
            <div ref={list} id={`${id}-menu`} className="nh-mode-list" role="menu" aria-label={t('modeMenu')}>
              {groups.map((group) => (
                <MenuGroup key={group.key} label={group.label}>
                  {group.options.map((option) => {
                    const index = flat.indexOf(option)
                    const checked = option.id === current
                    // On a blank session, the other engine's modes open a new session.
                    const opensNew = sessionId !== undefined && blank && !checked && !sameKind(option.id, current)
                    const description = option.harness ? t(HARNESS_DESCRIPTION[option.harness]) : option.description
                    return (
                      <button
                        key={option.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={checked}
                        className="nh-mode-option"
                        title={opensNew ? t('modeNewSessionHint') : undefined}
                        data-highlighted={index === highlighted ? '' : undefined}
                        tabIndex={-1}
                        onMouseMove={() => index !== highlighted && setHighlighted(index)}
                        onClick={() => void pick(option)}
                      >
                        <span className={`nh-brand nh-mode-option-icon${option.harness ? ' is-native' : ''}`}>
                          <ModeIcon option={option} size={16} />
                        </span>
                        <span className="nh-mode-option-text">
                          <span className="nh-mode-option-name">{option.name}</span>
                          {description && <span className="nh-mode-option-description">{description}</span>}
                        </span>
                        <span className="nh-picker-check">{checked && <IconCheckOutlineRegular />}</span>
                      </button>
                    )
                  })}
                </MenuGroup>
              ))}
            </div>
          </MenuSurface>,
          document.body,
        )}
    </div>
  )
}
