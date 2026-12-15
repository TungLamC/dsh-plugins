/** The groups of models a preview dialog lists, shared by the refresh and the reset dialogs. */

import { useId, useState, type ReactNode } from 'react'
import { IconChevronDownOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { GroupLine } from './model.ts'
import css from './RefreshSection.module.css'

interface GroupsProps {
  groups: GroupLine[]
  /** The checkboxes cannot be changed now. */
  disabled?: boolean
  /** A model the choice includes or leaves out was checked or unchecked. */
  onCheck?(group: 'added' | 'removed', id: string, on: boolean): void
}

/** The groups in a tinted panel: a solid line between groups, a dashed one between models. */
export function Groups({ groups, disabled = false, onCheck }: GroupsProps): ReactNode {
  if (groups.length === 0) return null
  return (
    <div className={css['groups']}>
      {groups.map(group => (
        <div key={group.kind} className={css['group']}>
          <span className={css['label']}>{group.heading}</span>
          {group.hint !== undefined && <p className={css['description']}>{group.hint}</p>}
          <ul className={css['items']}>
            {group.items.map((item) => {
              const kind = group.kind
              const text = (
                <>
                  <span className={css['itemName']}>{item.name}</span>
                  {item.name !== item.id && <code className={css['itemId']}>{item.id}</code>}
                </>
              )
              const checkable = item.checked !== undefined && (kind === 'added' || kind === 'removed')
              return (
                <li key={item.id} className={css['item']} data-checkable={checkable || undefined}>
                  {checkable
                    ? (
                        // The model's line itself is the label, so a checked model reads like an unchecked group's.
                        <label className={css['itemLine']}>
                          <input
                            type="checkbox"
                            className={css['check']}
                            checked={item.checked}
                            disabled={disabled}
                            onChange={(event) => { onCheck?.(kind, item.id, event.target.checked) }}
                          />
                          {text}
                        </label>
                      )
                    : <span className={css['itemLine']}>{text}</span>}
                  {item.details.map(detail => <span key={detail} className={css['description']}>{detail}</span>)}
                </li>
              )
            })}
          </ul>
        </div>
      ))}
    </div>
  )
}

/** A dashed divider with a chevron in its middle; the chevron turns over when the folded groups open. */
export function Folded({ children, showLabel, hideLabel }: { children: ReactNode; showLabel: string; hideLabel: string }): ReactNode {
  const [open, setOpen] = useState(false)
  const id = useId()
  const label = open ? hideLabel : showLabel
  return (
    <>
      <button type="button" className={css['toggle']} aria-expanded={open} aria-controls={id} aria-label={label} title={label} onClick={() => { setOpen(value => !value) }}>
        <span className={css['chevron']} aria-hidden="true"><IconChevronDownOutlineRegular size={14} /></span>
      </button>
      <div id={id} hidden={!open}>{open && children}</div>
    </>
  )
}
